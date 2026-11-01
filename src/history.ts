import { RequestError } from './request-error.js'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { access, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { writeAtomic } from './filesystem.js'
import type { IdleMaintenance } from './idle-maintenance.js'

// Executor-local Git-backed File History.
//
// The Executor owns the file history because it owns the files: the exact bytes before a change,
// the exact bytes written, and whether the write actually landed are only observable here. Core
// keeps call semantics (which Call, which Policy, which Agent). Bounded preview bytes and blob ids
// leave the Executor only for an authorized file-history preview.
//
// Storage is one bare Git repository per Workspace, outside the Workspace itself, so it never
// interacts with the user's own .git, index, branches or .gitignore. Git is used as a content
// addressed store, not as version control: each Call becomes one commit whose tree holds a
// meta.json blob plus the before/after blobs, reachable from refs/lens/calls/<call-id>. A ref per
// Call keeps every recorded object reachable (loose objects with no ref are pruned by git gc) and
// makes retention a single ref delete.
// File bytes and metadata use native Git blobs; Git handles compression and delta packing.
// Storage version 3 rejects the earlier zstd-wrapped blob layout instead of reinterpreting it.
//
// Metadata lives in Git too rather than in a sidecar database: the Executor stays at two pure-JS
// dependencies, and there is only one store that can be inconsistent after a crash instead of two
// that can disagree with each other.

export type ChangeStatus = 'PREPARED' | 'COMMITTED' | 'ABORTED' | 'UNKNOWN'

export interface FileChange {
  readonly ordinal: number
  readonly absolutePath: string
  readonly rootPath: string
  readonly existedBefore: boolean
  // Git blob id of the content before the Call; null when the file did not exist.
  readonly beforeOid: string | null
  // Git blob id of the content the Call wrote; null when the file does not exist after the Call.
  readonly afterOid: string | null
}

export type ReplyValue = Readonly<Record<string, string | number | boolean>>

export interface ChangeRecord {
  readonly version: 3
  readonly workspaceId: string
  readonly callId: string
  readonly sequence: number
  readonly status: ChangeStatus
  readonly createdAt: string
  readonly files: readonly FileChange[]
  // Digest of the request that produced this record, and the response that was sent for it. Together
  // they make a retried EditFile/PatchFile idempotent: the same Call id with the same digest replays
  // the recorded reply instead of touching the file again. Empty/null when no reply was recorded.
  readonly requestDigest: string
  readonly reply: ReplyValue | null
}

export interface PendingChange {
  readonly absolutePath: string
  readonly rootPath: string
  readonly before: Buffer | null
  readonly after: Buffer | null
}

export interface RevertedFile {
  readonly callId: string
  readonly path: string
  readonly action: 'restored' | 'deleted'
}

export interface RevertConflict {
  readonly callId: string
  readonly path: string
  // content_changed: the file no longer holds what the Call left behind, so restoring would
  // discard something this history does not know about.
  // unresolved: the record could not be resolved to a known outcome (see resolvePending()).
  // missing_record: no history for that Call id in this Workspace.
  // no_history: this Workspace has no history store at all, so nothing here was ever recorded or the
  // state directory was replaced. Distinct from missing_record because the remedy is different.
  // outside_workspace: the recorded path is no longer inside the declared Workspace roots. Unlike
  // the others this is a containment failure, so `force` must never override it.
  // path_changed: the recorded path now resolves to a different file.
  readonly reason: 'content_changed' | 'unresolved' | 'missing_record' | 'no_history' | 'outside_workspace' | 'path_changed'
}

export interface DescribedCall {
  readonly callId: string
  readonly found: boolean
  readonly status: ChangeStatus | ''
  readonly sequence: number
  readonly paths: readonly string[]
}

export interface DescribeOutcome {
  readonly revertable: boolean
  readonly calls: readonly DescribedCall[]
  readonly conflicts: readonly RevertConflict[]
  // The net effect on each path if the revert ran right now.
  readonly files: readonly { readonly path: string; readonly action: 'restored' | 'deleted' }[]
  readonly preview?: FileHistoryPreview
}

export interface FileHistoryPreview {
  readonly path: string
  readonly currentHash: string
  readonly targetHash: string
  readonly currentText: string
  readonly targetText: string
  readonly binary: boolean
  readonly truncated: boolean
  readonly currentExists: boolean
  readonly targetExists: boolean
}

interface Plan {
  readonly ordered: readonly ChangeRecord[]
  readonly missing: readonly string[]
  readonly target: ReadonlyMap<string, { readonly rootPath: string; readonly oid: string | null }>
  readonly touched: ReadonlyMap<string, readonly string[]>
  readonly conflicts: readonly RevertConflict[]
}

export interface RevertOutcome {
  readonly calls: readonly { readonly callId: string; readonly files: readonly RevertedFile[] }[]
  readonly conflicts: readonly RevertConflict[]
}

// Identifiers arrive from Core and are used as a directory name and a Git ref component, so they
// are validated rather than trusted: single path segment, no leading dot, no '..' (rejected by Git
// in ref names and the only sequence that could escape the state directory).
function valid(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value) && !value.includes('..')
}

function validWorkspace(value: string): boolean {
  if (!valid(value)) return false
  // Core generates lowercase workspace UUIDs. Require one spelling on Windows
  // rather than folding lock/cache keys across potentially case-sensitive folders.
  // Existing directories are never renamed or silently redirected.
  return process.platform !== 'win32' || (value === value.toLowerCase() && !value.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u.test(value))
}

export class FileHistory {
  readonly #repositories = new Map<string, Promise<Repository>>()
  readonly #locks = new Map<string, Promise<void>>()
  readonly #inflight = new Map<string, Promise<unknown>>()
  readonly #paths = new Map<string, Promise<void>>()

  constructor(readonly stateRoot: string, readonly maintenance?: IdleMaintenance) {}

  /** Register existing stores so a restart cannot strand unreferenced objects. */
  async initialize(): Promise<void> {
    if (this.maintenance === undefined) return
    let entries
    try { entries = await readdir(resolve(this.stateRoot, 'workspaces'), { withFileTypes: true }) }
    catch (error) { if (missing(error)) return; throw error }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && validWorkspace(entry.name) && await exists(this.#gitDir(entry.name))) this.#touchWorkspace(entry.name, true)
    }
  }

  // Single writer per state directory. Two Executor processes sharing one EXECUTOR_STATE_DIR would
  // interleave ref updates and sequence numbers with nothing coordinating them, so the second one
  // refuses to start rather than corrupting the first one's history.
  // Stable identity for this state directory, reported through Health. The directory holds the only
  // copy of the file history: deleting it silently makes every earlier Call unrevertable, and without
  // an id that is indistinguishable from the history having been pruned. Callers can compare it
  // across restarts to notice a replacement.
  async identity(): Promise<{ readonly directory: string; readonly id: string; readonly createdAt: string }> {
    const path = resolve(this.stateRoot, 'state.json')
    const existing = await read(path)
    if (existing !== null) {
      try {
        const parsed: unknown = JSON.parse(existing.toString('utf8'))
        if (typeof parsed === 'object' && parsed !== null) {
          const fields = parsed as Readonly<Record<string, unknown>>
          if (typeof fields.id === 'string' && typeof fields.createdAt === 'string') {
            return { directory: this.stateRoot, id: fields.id, createdAt: fields.createdAt }
          }
        }
      } catch {
        // Unreadable identity is replaced below rather than failing startup.
      }
    }
    const created = { id: randomUUID(), createdAt: new Date().toISOString() }
    await writeAtomic(path, Buffer.from(`${JSON.stringify(created, null, 2)}\n`, 'utf8'))
    return { directory: this.stateRoot, ...created }
  }

  async lock(): Promise<void> {
    await mkdir(this.stateRoot, { recursive: true })
    const path = resolve(this.stateRoot, 'executor.lock')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(path, 'wx')
        try {
          await handle.writeFile(`${process.pid}\n`, 'utf8')
        } finally {
          await handle.close()
        }
        process.once('exit', () => {
          try {
            unlinkSync(path)
          } catch {
            // Best effort: a leftover lock is detected as stale by pid on the next start.
          }
        })
        return
      } catch (error) {
        if (!conflict(error)) throw error
        const owner = Number.parseInt((await read(path))?.toString('utf8') ?? '', 10)
        if (Number.isSafeInteger(owner) && owner > 0 && alive(owner)) {
          throw new Error(`Another Executor (pid ${owner}) already owns ${this.stateRoot}. Set EXECUTOR_STATE_DIR to a different directory.`)
        }
        // The recorded pid is gone, so the previous process died without cleaning up. Reusing a pid
        // is possible in theory; delete ${path} by hand if this ever guesses wrong.
        await remove(path)
      }
    }
    throw new Error(`Could not acquire the Executor state lock at ${path}.`)
  }

  // Collapses requests that are already running for the same Call. replay() handles a retry that
  // arrives after the first attempt finished; this handles one that arrives while it is still in
  // flight, where there is no committed record to replay yet. Both callers get the same promise, so
  // the work happens once and a failure is reported to both.
  //
  // Keyed by digest as well as Call id: two concurrent requests carrying one Call id but different
  // arguments must not be collapsed into each other's answer. They stay separate and hit the digest
  // mismatch check instead.
  once<T>(workspaceId: string, callId: string, digest: string, action: () => Promise<T>): Promise<T> {
    if (!validWorkspace(workspaceId)) return Promise.reject(new RequestError('Workspace id is invalid.'))
    const key = `${workspaceId}\u0000${callId}\u0000${digest}`
    const existing = this.#inflight.get(key)
    if (existing !== undefined) return existing as Promise<T>
    const running = action().finally(() => this.#inflight.delete(key))
    this.#inflight.set(key, running)
    return running
  }

  // Serializes the whole read-record-write sequence for one file, keyed by the canonical path from
  // WorkspaceFiles.canonical(). Core's Resource Claims already keep same-file Calls apart, but that
  // check is a synchronous string comparison in Core that cannot resolve symlinks, junctions or
  // aliases -- only this side knows which spellings are the same file. Holding the lock here means
  // history integrity does not depend on Core's claim precision: two concurrent writes to one file
  // cannot both read the same "before" bytes and record chains that disagree with the disk.
  //
  // Different files still proceed in parallel. Nested under this, prepare/markCommitted take the
  // per-Workspace lock; the order is always path-then-Workspace, so the two cannot deadlock.
  serialize<T>(path: string, action: () => Promise<T>): Promise<T> {
    return this.#serializeKey(pathKey(path), action)
  }

  #serializeKey<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#paths.get(key) ?? Promise.resolve()
    const next = previous.then(action, action)
    const guard = next.then(() => undefined, () => undefined)
    this.#paths.set(key, guard)
    void guard.then(() => {
      if (this.#paths.get(key) === guard) this.#paths.delete(key)
    })
    return next
  }

  // Records the pre-change state and the intended post-change state, then returns the PREPARED
  // record. Callers must call this before touching the file: after the write, the "before" bytes
  // are gone and cannot be recovered.
  prepare(workspaceId: string, callId: string, changes: readonly PendingChange[], request: { readonly digest: string; readonly reply: ReplyValue } | null = null): Promise<ChangeRecord> {
    return this.#withLock(workspaceId, () => this.#prepare(workspaceId, callId, changes, request))
  }

  // Executor-side idempotency. A remote caller that wrote successfully but lost the response will
  // retry; without this, the retry either writes the same bytes again or -- for edit_file -- fails
  // with "old_string was not found" because the first attempt already applied it. The change record
  // is the idempotency record, so this costs no extra storage.
  //
  // This targets a sequential retry after a dropped response, which is the case that actually
  // happens. It does not try to deduplicate two genuinely concurrent requests carrying the same Call
  // id: those would need in-flight tracking, and Core dispatches a Call once.
  async replay(workspaceId: string, callId: string, digest: string, validate: (absolutePath: string) => Promise<string>): Promise<ReplyValue | null> {
    if (!await exists(this.#gitDir(workspaceId))) return null
    const stored = await this.read(workspaceId, callId)
    if (stored === null) return null
    if (stored.requestDigest === '' || stored.reply === null) return null
    // A Call's arguments are immutable in Core, so the same id with a different digest is a bug or a
    // forged request, never a legitimate retry.
    if (stored.requestDigest !== digest) throw new RequestError(`Call ${callId} was already recorded with different arguments.`, 'conflict')
    const resolved = await this.resolvePending(stored, validate)
    if (resolved.status === 'COMMITTED') return resolved.reply
    // The write never landed, so the retry should really happen.
    if (resolved.status === 'ABORTED') return null
    throw new RequestError(`Call ${callId} has an unresolved history record; refusing to guess whether it was applied.`, 'failed_precondition')
  }

  markCommitted(record: ChangeRecord): Promise<void> {
    return this.#withLock(record.workspaceId, () => this.#restatus(record, 'COMMITTED'))
  }

  markAborted(record: ChangeRecord): Promise<void> {
    return this.#withLock(record.workspaceId, () => this.#restatus(record, 'ABORTED'))
  }

  // Drops the history for the given Calls. Deleting the ref is what makes the recorded objects
  // unreachable. Physical reclamation runs through the process's idle maintenance
  // queue, not in the RPC. Core alone decides which Calls stop being revertable.
  delete(workspaceId: string, callIds: readonly string[], authorize: () => void = () => undefined): Promise<{ readonly deleted: number; readonly missing: number }> {
    return this.#withLock(workspaceId, () => { authorize(); return this.#delete(workspaceId, callIds, authorize) })
  }

  async #prepare(workspaceId: string, callId: string, changes: readonly PendingChange[], request: { readonly digest: string; readonly reply: ReplyValue } | null): Promise<ChangeRecord> {
    if (!valid(callId)) throw new RequestError('Call id is invalid.')
    const repository = await this.#repository(workspaceId)
    const sequence = await this.#nextSequence(workspaceId, repository)
    const files = changes.map((change, ordinal) => ({
      ordinal,
      absolutePath: change.absolutePath,
      rootPath: change.rootPath,
      existedBefore: change.before !== null,
      beforeOid: change.before === null ? null : blobId(repository.hash, change.before),
      afterOid: change.after === null ? null : blobId(repository.hash, change.after)
    }))
    const record: ChangeRecord = {
      version: 3,
      workspaceId,
      callId,
      sequence,
      status: 'PREPARED',
      createdAt: new Date().toISOString(),
      files,
      requestDigest: request?.digest ?? '',
      reply: request?.reply ?? null
    }
    const blobs = new Map<string, Buffer>()
    for (const change of changes) {
      if (change.before !== null) blobs.set(blobId(repository.hash, change.before), change.before)
      if (change.after !== null) blobs.set(blobId(repository.hash, change.after), change.after)
    }
    await this.#write(repository, record, blobs)
    return record
  }

  async read(workspaceId: string, callId: string): Promise<ChangeRecord | null> {
    if (!valid(callId)) throw new RequestError('Call id is invalid.')
    if (!await exists(this.#gitDir(workspaceId))) return null
    this.#touchWorkspace(workspaceId)
    const repository = await this.#repository(workspaceId)
    const commit = await this.#refValue(repository, reference(callId))
    if (commit === null) return null
    const raw = await this.#object(repository, `${commit}:meta.json`)
    if (raw === null) throw new Error('A history record has an unsupported or damaged layout.')
    return asRecord(raw)
  }

  async readBlob(workspaceId: string, oid: string): Promise<Buffer | null> {
    if (!/^[0-9a-f]{40,64}$/u.test(oid)) throw new RequestError('Object id is invalid.')
    if (!await exists(this.#gitDir(workspaceId))) return null
    this.#touchWorkspace(workspaceId)
    return this.#repository(workspaceId).then((repository) => this.#object(repository, oid))
  }

  // Resolves a PREPARED record left behind by a crash. Both object ids are recorded, so the
  // outcome is decidable by hashing what is on disk now: matching afterOid means the write landed,
  // matching beforeOid means it did not, anything else is genuinely unknown and stays unrevertable
  // unless the caller forces it. Never retried automatically.
  resolvePending(record: ChangeRecord, validate: (absolutePath: string) => Promise<string>): Promise<ChangeRecord> {
    return this.#withLock(record.workspaceId, async () => {
      const paths = record.status === 'PREPARED' ? await Promise.all(record.files.map(file => historyPath(file.absolutePath, validate))) : []
      return this.#resolvePending(record, paths)
    })
  }

  async #resolvePending(record: ChangeRecord, paths: readonly string[]): Promise<ChangeRecord> {
    const resolved = await this.#statusOf(record, paths)
    if (resolved.status !== record.status) await this.#restatus(record, resolved.status)
    return resolved
  }

  // The same judgement without writing it down, so describe() stays a pure read: it can be polled
  // by a UI without taking the Workspace lock or amending records. The next revert persists it.
  async #statusOf(record: ChangeRecord, paths: readonly string[]): Promise<ChangeRecord> {
    if (record.status !== 'PREPARED') return record
    if (paths.length !== record.files.length) throw new Error('Prepared history paths were not validated.')
    const repository = await this.#repository(record.workspaceId)
    const observed = await Promise.all(paths.map(path => currentOid(repository.hash, path)))
    const after = record.files.every((file, index) => observed[index] === file.afterOid)
    const before = record.files.every((file, index) => observed[index] === file.beforeOid)
    return { ...record, status: after ? 'COMMITTED' : before ? 'ABORTED' : 'UNKNOWN' }
  }

  // Answers "what would RevertCall do right now" without doing it. Runs the identical simulation, so
  // a clean preview and a failing revert cannot disagree about the same input. Read-only and
  // unlocked; the answer is a snapshot that another writer can invalidate, which is why RevertCall
  // re-runs the simulation itself instead of trusting a previous preview.
  async describe(workspaceId: string, callIds: readonly string[], validate: (absolutePath: string) => Promise<string>, previewPath?: string): Promise<DescribeOutcome> {
    if (!await exists(this.#gitDir(workspaceId))) {
      if (previewPath !== undefined) throw new RequestError('The preview path is not part of this revert.')
      return {
        revertable: false,
        calls: callIds.map((callId) => ({ callId, found: false, status: '' as const, sequence: 0, paths: [] })),
        conflicts: callIds.map((callId) => ({ callId, path: '', reason: 'no_history' as const })),
        files: []
      }
    }
    const plan = await this.#plan(workspaceId, callIds, validate, (record, paths) => this.#statusOf(record, paths))
    const described = [
      ...plan.ordered.map((record) => ({
        callId: record.callId,
        found: true,
        status: record.status,
        sequence: record.sequence,
        paths: plan.touched.get(record.callId) ?? []
      })),
      ...plan.missing.map((callId) => ({ callId, found: false, status: '' as const, sequence: 0, paths: [] }))
    ]
    let preview: FileHistoryPreview | undefined
    if (previewPath !== undefined) {
      const target = plan.target.get(previewPath)
      if (target === undefined) throw new RequestError('The preview path is not part of this revert.')
      const path = await historyPath(previewPath, validate)
      const repository = await this.#repository(workspaceId)
      const current = await read(path)
      const destination = target.oid === null ? null : await this.#object(repository, target.oid)
      if (target.oid !== null && destination === null) throw new Error('The file history target is missing.')
      const currentPart = previewText(current)
      const targetPart = previewText(destination)
      const binary = currentPart.binary || targetPart.binary
      preview = {
        path,
        currentHash: current === null ? '' : blobId(repository.hash, current),
        targetHash: target.oid ?? '',
        currentText: binary ? '' : currentPart.text,
        targetText: binary ? '' : targetPart.text,
        binary,
        truncated: currentPart.truncated || targetPart.truncated,
        currentExists: current !== null,
        targetExists: destination !== null
      }
    }
    return {
      revertable: plan.conflicts.length === 0 && plan.target.size > 0,
      calls: described,
      conflicts: plan.conflicts,
      files: [...plan.target].map(([path, entry]) => ({ path, action: entry.oid === null ? 'deleted' as const : 'restored' as const })),
      ...(preview === undefined ? {} : { preview })
    }
  }

  // Restores the files touched by the given Calls to their pre-Call state.
  //
  // Preflight is a full simulation before anything is written, and it is all or nothing. Records
  // are walked newest first; each path carries an expected content id, starting from what is on
  // disk now and becoming that record's beforeOid once applied. A record only applies if the
  // expected id equals its afterOid, so reverting a Call whose file was changed afterwards -- by a
  // user, a terminal command, or by another Call the caller did not include -- reports a conflict
  // instead of writing over it. The old Core-side patch mechanism applied blindly whenever the
  // line count happened to match.
  //
  // Each path is then written once, to its final state, and the revert itself is recorded as a new
  // change under its own Call id, so a revert can be reverted.
  async revert(
    workspaceId: string,
    callIds: readonly string[],
    revertCallId: string,
    force: boolean,
    validate: (absolutePath: string) => Promise<string>,
    authorize: () => void = () => undefined
  ): Promise<RevertOutcome> {
    // Which files a revert writes is only known after reading its records, and reads need no lock, so
    // the lock set is computed first and every affected file is locked before the Workspace lock is
    // taken. That keeps the acquisition order identical to a write (files, then Workspace): a revert
    // can never hold the Workspace lock while waiting for a file, so the two cannot deadlock. Sorting
    // and de-duplicating by lock key stops two reverts from deadlocking against each other, and stops
    // one revert from trying to take the same lock twice when two of its paths fold to one key.
    const keys = new Set<string>()
    if (await exists(this.#gitDir(workspaceId))) {
      for (const callId of callIds) {
        const stored = await this.read(workspaceId, callId)
        for (const file of stored?.files ?? []) keys.add(pathKey(file.absolutePath))
      }
    }
    const ordered = [...keys].sort()
    return this.#withPaths(ordered, 0, () => this.#withLock(workspaceId, () => { authorize(); return this.#revert(workspaceId, callIds, revertCallId, force, validate, keys, authorize) }))
  }

  #withPaths<T>(keys: readonly string[], index: number, action: () => Promise<T>): Promise<T> {
    const key = keys[index]
    if (key === undefined) return action()
    return this.#serializeKey(key, () => this.#withPaths(keys, index + 1, action))
  }

  // Walks the requested records newest first and works out, per path, whether the revert can apply.
  // Each path carries an expected content id: it starts as what is on disk now and becomes that
  // record's beforeOid once applied, so the chain is checked as a whole. A record only applies if
  // the expected id equals its afterOid -- reverting a Call whose file changed afterwards, or
  // skipping a Call in the middle of a chain, produces a conflict instead of an incoherent file.
  //
  // `resolve` decides whether a PREPARED record's resolution is persisted (revert) or merely
  // computed (describe).
  async #plan(
    workspaceId: string,
    callIds: readonly string[],
    validate: (absolutePath: string) => Promise<string>,
    resolve: (record: ChangeRecord, paths: readonly string[]) => Promise<ChangeRecord>
  ): Promise<Plan> {
    const conflicts: RevertConflict[] = []
    const records: { record: ChangeRecord; paths: readonly { path: string | null; reason: 'outside_workspace' | 'path_changed' }[] }[] = []
    const missing: string[] = []
    for (const callId of callIds) {
      const stored = await this.read(workspaceId, callId)
      if (stored === null) {
        missing.push(callId)
        conflicts.push({ callId, path: '', reason: 'missing_record' })
        continue
      }
      const paths = await Promise.all(stored.files.map(async file => {
        try { return { path: await historyPath(file.absolutePath, validate), reason: 'outside_workspace' as const } }
        catch (error) { return { path: null, reason: error instanceof RequestError && error.kind === 'conflict' ? 'path_changed' as const : 'outside_workspace' as const } }
      }))
      const safePaths = paths.flatMap(entry => entry.path === null ? [] : [entry.path])
      const record = safePaths.length === paths.length ? await resolve(stored, safePaths) : stored
      records.push({ record, paths })
    }
    const repository = await this.#repository(workspaceId)
    const ordered = [...records].sort((left, right) => right.record.sequence - left.record.sequence)
    const expected = new Map<string, string | null>()
    const target = new Map<string, { readonly rootPath: string; readonly oid: string | null }>()
    const touched = new Map<string, readonly string[]>()
    for (const { record, paths } of ordered) {
      for (const [index, file] of record.files.entries()) {
        // Re-validated against the Workspace roots as they are now, not as they were when the
        // record was written, and the confirmed path is what gets written: WorkspaceFiles stays the
        // only path authority even though the path came out of the history store. A path that has
        // since fallen outside the Workspace is reported, not written and not thrown, so one drifted
        // record cannot fail the whole request.
        const entry = paths[index]
        const path = entry?.path
        if (path === null || path === undefined) {
          conflicts.push({ callId: record.callId, path: file.absolutePath, reason: entry?.reason ?? 'outside_workspace' })
          continue
        }
        if (!expected.has(path)) expected.set(path, await currentOid(repository.hash, path))
        if (record.status === 'UNKNOWN') conflicts.push({ callId: record.callId, path, reason: 'unresolved' })
        else if (expected.get(path) !== file.afterOid) conflicts.push({ callId: record.callId, path, reason: 'content_changed' })
        expected.set(path, file.beforeOid)
        target.set(path, { rootPath: file.rootPath, oid: file.beforeOid })
        touched.set(record.callId, [...touched.get(record.callId) ?? [], path])
      }
    }
    return { ordered: ordered.map(entry => entry.record), missing, target, touched, conflicts }
  }

  async #revert(
    workspaceId: string,
    callIds: readonly string[],
    revertCallId: string,
    force: boolean,
    validate: (absolutePath: string) => Promise<string>,
    locked: ReadonlySet<string>,
    authorize: () => void
  ): Promise<RevertOutcome> {
    // No store for this Workspace at all: say so rather than reporting every Call as individually
    // absent, which reads like the Calls were pruned instead of the store being missing.
    if (!await exists(this.#gitDir(workspaceId))) {
      return { calls: [], conflicts: callIds.map((callId) => ({ callId, path: '', reason: 'no_history' as const })) }
    }
    const repository = await this.#repository(workspaceId)
    const { ordered, target, touched, conflicts } = await this.#plan(workspaceId, callIds, validate, (record, paths) => this.#resolvePending(record, paths))
    // `force` waives content_changed and unresolved -- both are "the file is not what we recorded",
    // which is the user's call to override. It never waives containment or a changed target path.
    const blocked = conflicts.some((entry) => entry.reason === 'outside_workspace' || entry.reason === 'path_changed')
    if (blocked || (conflicts.length > 0 && !force)) return { calls: [], conflicts }
    if (target.size === 0) return { calls: [], conflicts }
    // Self-check on the invariant above: the lock set was computed before the Workspace lock, so a
    // record that appeared in between would produce a path this call never locked. Core prevents that
    // (a Call cannot be executing and being reverted at once) but resting on an argument is not the
    // same as checking, and writing a file unlocked is exactly what this is meant to prevent.
    for (const path of target.keys()) {
      if (!locked.has(pathKey(path))) throw new Error('The history changed while the revert was being prepared; nothing was written.')
    }
    const changes: PendingChange[] = []
    const actions = new Map<string, 'restored' | 'deleted'>()
    for (const [absolutePath, entry] of target) {
      const before = await read(absolutePath)
      const after = entry.oid === null ? null : await this.#object(repository, entry.oid)
      if (entry.oid !== null && after === null) throw new Error('A recorded object is missing from the history store.')
      changes.push({ absolutePath, rootPath: entry.rootPath, before, after })
      actions.set(absolutePath, after === null ? 'deleted' : 'restored')
    }
    const record = await this.#prepare(workspaceId, revertCallId, changes, null)
    try {
      for (const change of changes) {
        authorize()
        if (change.after === null) await remove(change.absolutePath)
        else await writeAtomic(change.absolutePath, change.after, false, authorize)
      }
    } catch (error) {
      // A later file may fail after earlier files were restored. Judge the bytes
      // under the existing Workspace lock; taking resolvePending's lock here
      // would deadlock. If observation or persistence fails, leave the last
      // durable record available for recovery and preserve the write failure.
      try {
        const paths = await Promise.all(record.files.map(file => historyPath(file.absolutePath, validate)))
        await this.#resolvePending(record, paths)
      } catch { /* The original write error takes precedence. */ }
      throw error
    }
    await this.#restatus(record, 'COMMITTED')
    return {
      calls: ordered.map((entry) => ({
        callId: entry.callId,
        files: (touched.get(entry.callId) ?? []).map((path) => ({ callId: entry.callId, path, action: actions.get(path) ?? 'restored' }))
      })),
      conflicts
    }
  }

  async #delete(workspaceId: string, callIds: readonly string[], authorize: () => void): Promise<{ readonly deleted: number; readonly missing: number }> {
    for (const callId of callIds) {
      if (!valid(callId)) throw new RequestError('Call id is invalid.')
    }
    const gitDir = this.#gitDir(workspaceId)
    // Do not create a repository just to delete from it: a Workspace with no recorded history has
    // nothing to drop, and cleanup should not leave empty stores behind.
    if (!await exists(gitDir)) return { deleted: 0, missing: callIds.length }
    const repository = await this.#repository(workspaceId)
    const listed = await git(repository.gitDir, ['for-each-ref', '--format=%(refname)', 'refs/lens/calls/'])
    const present = new Set(listed.toString('utf8').split('\n').filter((line) => line.length > 0))
    const removable = callIds.filter((callId) => present.has(reference(callId)))
    if (removable.length === 0) return { deleted: 0, missing: callIds.length }
    // Any staging ref still present is debris from a failed CAS: they only exist transiently inside a
    // locked #write, and this runs under the same lock. Left behind they would keep dead objects
    // reachable and unreclaimable.
    const staging = (await git(repository.gitDir, ['for-each-ref', '--format=%(refname)', 'refs/lens/staging/'])).toString('utf8')
      .split('\n').filter((line) => line.length > 0)
    const commands = [...removable.map((callId) => `delete ${reference(callId)}\n`), ...staging.map((ref) => `delete ${ref}\n`)].join('')
    authorize()
    await git(repository.gitDir, ['update-ref', '--stdin'], Buffer.from(commands, 'utf8'))
    return { deleted: removable.length, missing: callIds.length - removable.length }
  }

  #touchWorkspace(workspaceId: string, wrote = false): void {
    const maintenance = this.maintenance
    if (maintenance === undefined) return
    const key = this.#gitDir(workspaceId)
    if (wrote) {
      maintenance.track(key, current => this.#withLock(workspaceId, async () => {
        // Recheck after waiting for a writer: work queued since the idle check
        // invalidates this pass. Once GC starts, retain the mutex until it ends.
        if (!current()) return false
        if (!await exists(key)) return true
        const repository = await openRepository(key, false)
        if (!current()) return false
        await git(repository.gitDir, ['gc', '--prune=now', '--quiet'])
        return true
      }, true))
    }
    maintenance.touch(key)
  }

  // Serializes everything that mutates one Workspace's history: sequence allocation, record writes,
  // status transitions, revert and gc. `git fast-import` sets refs without compare-and-swap, so
  // ordering has to come from here. Combined with lock(), one Workspace has exactly one writer.
  // Reads (read/readBlob) are left unlocked -- Git object reads are safe against concurrent writes.
  #withLock<T>(workspaceId: string, action: () => Promise<T>, background = false): Promise<T> {
    if (!validWorkspace(workspaceId)) return Promise.reject(new RequestError('Workspace id is invalid.'))
    if (!background) this.#touchWorkspace(workspaceId, true)
    const previous = this.#locks.get(workspaceId) ?? Promise.resolve()
    const next = previous.then(action, action).finally(() => {
      if (!background) this.maintenance?.touch(this.#gitDir(workspaceId))
    })
    this.#locks.set(workspaceId, next.then(() => undefined, () => undefined))
    return next
  }

  async #restatus(record: ChangeRecord, status: ChangeStatus): Promise<void> {
    if (record.status === status) return
    const repository = await this.#repository(record.workspaceId)
    await this.#write(repository, { ...record, status }, new Map())
  }

  // One fast-import invocation writes every blob, the tree and the commit; a second, atomic
  // `update-ref --stdin` moves the real ref under compare-and-swap and drops the staging ref.
  //
  // fast-import sets refs with no CAS of its own, so it writes to refs/lens/staging/<call-id> and
  // never to the live ref. The ref only moves if it still holds what this call read, which makes a
  // lost update impossible rather than merely unlikely: the per-Workspace mutex and the state
  // directory lock are what normally prevent contention, and this is what happens if either is
  // wrong, or if something outside this process touches the repository.
  //
  // Status changes reuse the already stored blobs by object id and only add a new meta.json.
  async #write(repository: Repository, record: ChangeRecord, blobs: ReadonlyMap<string, Buffer>): Promise<void> {
    const meta = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
    const marks = new Map<string, number>()
    const parts: Buffer[] = []
    let mark = 1
    for (const [oid, bytes] of blobs) {
      marks.set(oid, mark)
      parts.push(Buffer.from(`blob\nmark :${mark}\n`, 'utf8'), frame(bytes))
      mark += 1
    }
    const metaMark = mark
    parts.push(Buffer.from(`blob\nmark :${metaMark}\n`, 'utf8'), frame(meta))
    const ref = reference(record.callId)
    const staging = `refs/lens/staging/${record.callId}`
    const expected = await this.#refValue(repository, ref)
    parts.push(Buffer.from(`commit ${staging}\ncommitter Lens Executor <lens@localhost> ${Math.floor(Date.now() / 1000)} +0000\n`, 'utf8'))
    parts.push(frame(Buffer.from(`${record.status} ${record.callId}\n`, 'utf8')))
    // Chain onto whatever the ref holds now, both for a status change and for a retry that supersedes
    // an ABORTED attempt, so the superseded commit stays reachable until the ref is deleted.
    parts.push(Buffer.from(expected === null ? 'deleteall\n' : `from ${expected}\n`, 'utf8'))
    parts.push(Buffer.from(`M 100644 :${metaMark} meta.json\n`, 'utf8'))
    for (const file of record.files) {
      if (file.beforeOid !== null) parts.push(Buffer.from(`M 100644 ${entry(marks, file.beforeOid)} ${file.ordinal}.before\n`, 'utf8'))
      if (file.afterOid !== null) parts.push(Buffer.from(`M 100644 ${entry(marks, file.afterOid)} ${file.ordinal}.after\n`, 'utf8'))
    }
    parts.push(Buffer.from('\ndone\n', 'utf8'))
    await git(repository.gitDir, ['fast-import', '--done', '--quiet'], Buffer.concat(parts))
    // One atomic batch: move the live ref only if it is still `expected`, and drop the staging ref.
    // An empty old value means "must not exist", which is what a first record needs.
    const commands = `update ${ref} ${staging} ${expected ?? ''}\ndelete ${staging}\n`
    try {
      await git(repository.gitDir, ['update-ref', '--stdin'], Buffer.from(commands, 'utf8'))
    } catch (error) {
      // The batch is atomic, so a rejected update leaves the staging ref behind holding the new
      // objects reachable. Drop it, or gc can never reclaim them.
      await git(repository.gitDir, ['update-ref', '-d', staging]).catch(() => undefined)
      throw new Error(`The history ref for ${record.callId} changed concurrently: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async #refValue(repository: Repository, ref: string): Promise<string | null> {
    const result = await run('git', ['--git-dir', repository.gitDir, 'rev-parse', '--verify', '--quiet', ref])
    const value = result.stdout.toString('utf8').trim()
    return result.code === 0 && value.length > 0 ? value : null
  }

  async #object(repository: Repository, name: string): Promise<Buffer | null> {
    const result = await run('git', ['--git-dir', repository.gitDir, 'cat-file', '--batch'], Buffer.from(`${name}\n`, 'utf8'))
    if (result.code !== 0) throw new Error(`git cat-file failed: ${result.stderr.trim()}`)
    const header = result.stdout.indexOf(0x0a)
    if (header < 0) throw new Error('git cat-file returned no header.')
    const fields = result.stdout.subarray(0, header).toString('utf8').split(' ')
    if (fields[1] === undefined || fields[1] === 'missing') return null
    const size = Number(fields[2])
    if (!Number.isSafeInteger(size)) throw new Error('git cat-file returned an invalid size.')
    return result.stdout.subarray(header + 1, header + 1 + size)
  }

  #gitDir(workspaceId: string): string {
    if (!validWorkspace(workspaceId)) throw new RequestError('Workspace id is invalid.')
    return resolve(this.stateRoot, 'workspaces', workspaceId, 'history.git')
  }

  #repository(workspaceId: string): Promise<Repository> {
    const existing = this.#repositories.get(workspaceId)
    if (existing !== undefined) return existing
    const created = openRepository(this.#gitDir(workspaceId))
    this.#repositories.set(workspaceId, created)
    return created.catch((error: unknown) => {
      this.#repositories.delete(workspaceId)
      throw error
    })
  }

  // Per-Workspace monotonic sequence, used to order a revert without depending on Core's clock or
  // on the order the caller listed Call ids in. Callers hold the Workspace lock, so the
  // read-increment-write needs no further coordination inside this process.
  async #nextSequence(workspaceId: string, repository: Repository): Promise<number> {
    const path = resolve(this.stateRoot, 'workspaces', workspaceId, 'sequence')
    const stored = await read(path)
    if (stored === null) {
      // Repository initialization may have completed before the first counter
      // write was interrupted. Only an empty history can safely start at one;
      // staging refs also preserve attempts whose publication was interrupted.
      const refs = await git(repository.gitDir, ['for-each-ref', '--format=%(refname)', 'refs/lens/calls/', 'refs/lens/staging/'])
      if (refs.toString('utf8').trim() !== '') throw new Error('File history sequence is missing from a nonempty history repository.')
    }
    const source = stored?.toString('utf8')
    const current = source === undefined ? 0 : /^[1-9][0-9]*\n?$/u.test(source) ? Number(source) : NaN
    if (!Number.isSafeInteger(current)) throw new Error('File history sequence is corrupt.')
    if (current >= Number.MAX_SAFE_INTEGER) throw new Error('File history sequence is exhausted.')
    const value = current + 1
    await writeAtomic(path, Buffer.from(`${value}\n`, 'utf8'))
    return value
  }
}

interface Repository {
  readonly gitDir: string
  readonly hash: 'sha1' | 'sha256'
}

async function openRepository(gitDir: string, create = true): Promise<Repository> {
  if (create) await mkdir(dirname(gitDir), { recursive: true })
  const existing = await run('git', ['--git-dir', gitDir, 'rev-parse', '--show-object-format'])
  if (existing.code === 0) {
    const version = await run('git', ['--git-dir', gitDir, 'config', '--get', 'lens.storageVersion'])
    if (version.code !== 0 || version.stdout.toString('utf8').trim() !== '3') {
      throw new Error('Unsupported file history storage format; expected native Git storage version 3. Use a new state directory.')
    }
  }
  if (existing.code !== 0) {
    if (!create) throw new Error('File history repository is unavailable for maintenance.')
    // sha256 is preferable and costs nothing here because this repository never interoperates with
    // any other. git older than 2.29 rejects the flag, so fall back to the default format.
    const sha256 = await run('git', ['init', '--bare', '--quiet', '--object-format=sha256', gitDir])
    if (sha256.code !== 0) {
      const plain = await run('git', ['init', '--bare', '--quiet', gitDir])
      if (plain.code !== 0) throw new Error(`git init failed: ${plain.stderr.trim() || 'is git installed?'}`)
    }
    // Automatic gc in a long running server can repack at unpredictable moments; retention runs on
    // the Executor's own schedule instead.
    await git(gitDir, ['config', 'gc.auto', '0'])
    await git(gitDir, ['config', 'lens.storageVersion', '3'])
  }
  const format = (existing.code === 0 ? existing : await run('git', ['--git-dir', gitDir, 'rev-parse', '--show-object-format'])).stdout.toString('utf8').trim()
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`Unsupported Git object format '${format}'.`)
  return { gitDir, hash: format }
}

// Git's object id is the hash of "blob <byte length>\0" followed by the content, so the id of
// content the Executor already holds is computable without spawning git.
function blobId(hash: 'sha1' | 'sha256', bytes: Buffer): string {
  return createHash(hash).update(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`, 'utf8'), bytes])).digest('hex')
}

function previewText(bytes: Buffer | null): { readonly text: string; readonly binary: boolean; readonly truncated: boolean } {
  if (bytes === null) return { text: '', binary: false, truncated: false }
  const limit = 128 * 1024
  const truncated = bytes.length > limit
  if (bytes.includes(0)) return { text: '', binary: true, truncated }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const text = decoder.decode(bytes)
    return { text: truncated ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, limit), { stream: true }) : text, binary: false, truncated }
  } catch {
    return { text: '', binary: true, truncated }
  }
}

async function currentOid(hash: 'sha1' | 'sha256', path: string): Promise<string | null> {
  const bytes = await read(path)
  return bytes === null ? null : blobId(hash, bytes)
}

function entry(marks: ReadonlyMap<string, number>, oid: string): string {
  const mark = marks.get(oid)
  return mark === undefined ? oid : `:${mark}`
}

// Case folded wherever the filesystem is case-insensitive, so two spellings of one file share a lock.
function pathKey(path: string): string {
  return process.platform === 'linux' ? path : path.toLowerCase()
}

async function historyPath(path: string, validate: (absolutePath: string) => Promise<string>): Promise<string> {
  const resolved = await validate(path)
  if (pathKey(resolved) !== pathKey(path)) throw new RequestError('A recorded file now resolves to a different path.', 'conflict')
  return resolved
}

function reference(callId: string): string {
  return `refs/lens/calls/${callId}`
}

// fast-import's length prefixed payload. Byte counted, so any content is safe: NUL bytes, invalid
// UTF-8 and missing trailing newlines all round-trip exactly.
function frame(bytes: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`data ${bytes.byteLength}\n`, 'utf8'), bytes])
}

async function git(gitDir: string, args: readonly string[], input?: Buffer): Promise<Buffer> {
  const result = await run('git', ['--git-dir', gitDir, ...args], input)
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${result.stderr.trim() || 'is git installed?'}`)
  return result.stdout
}

// Deliberately not execution/process.ts: that collects output as text, and Git object content must
// stay bytes. No timeout either -- these are local plumbing commands on the Executor's own store,
// and a hung one should surface as a stuck RPC rather than a silently truncated history record.
function run(command: string, args: readonly string[], input?: Buffer): Promise<{ readonly code: number; readonly stdout: Buffer; readonly stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.once('error', reject)
    child.stdin.once('error', () => undefined)
    child.once('close', (code) => accept({ code: code ?? -1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') }))
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

function asRecord(raw: Buffer): ChangeRecord {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw))
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('A history record is invalid.')
  const fields = value as Readonly<Record<string, unknown>>
  if (fields.version !== 3) throw new Error('Unsupported file history record format.')
  const valid = typeof fields.callId === 'string'
    && typeof fields.workspaceId === 'string'
    && Number.isSafeInteger(fields.sequence) && Number(fields.sequence) > 0
    && ['PREPARED', 'COMMITTED', 'ABORTED', 'UNKNOWN'].includes(String(fields.status))
    && Array.isArray(fields.files)
    && fields.files.every(isFileChange)
    && typeof fields.requestDigest === 'string'
    && (fields.reply === null || isReply(fields.reply))
  if (!valid) throw new Error('A history record is invalid.')
  return value as ChangeRecord
}

function isFileChange(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const file = value as Record<string, unknown>
  if (!Number.isSafeInteger(file.ordinal) || Number(file.ordinal) < 0 || typeof file.absolutePath !== 'string'
    || typeof file.rootPath !== 'string' || typeof file.existedBefore !== 'boolean') return false
  for (const side of ['before', 'after']) {
    const oid = file[`${side}Oid`]
    if (oid !== null && (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid))) return false
  }
  return file.existedBefore === (file.beforeOid !== null)
}

function isReply(value: unknown): value is ReplyValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
}

async function read(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

async function remove(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
}

function missing(error: unknown): boolean {
  return code(error) === 'ENOENT'
}

function conflict(error: unknown): boolean {
  return code(error) === 'EEXIST'
}

function code(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

// EPERM means the process exists but belongs to another user, which still counts as alive.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return code(error) === 'EPERM'
  }
}
