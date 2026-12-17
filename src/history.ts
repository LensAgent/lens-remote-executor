import { RequestError } from './request-error.js'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { access, mkdir, readFile, readdir } from 'node:fs/promises'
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

type Scalar = string | number | boolean
export type ReplyValue = Readonly<Record<string, Scalar | readonly Readonly<Record<string, Scalar>>[]>>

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

export interface DescribedCall {
  readonly callId: string
  readonly found: boolean
  readonly status: ChangeStatus | ''
  readonly sequence: number
  readonly paths: readonly string[]
}

export interface DescribeOutcome {
  readonly calls: readonly DescribedCall[]
  readonly preview?: FileHistoryPreview
}

export interface FileHistoryPreview {
  readonly path: string
  readonly afterHash: string
  readonly beforeHash: string
  readonly afterText: string
  readonly beforeText: string
  readonly binary: boolean
  readonly truncated: boolean
  readonly afterExists: boolean
  readonly beforeExists: boolean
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
  // copy of the file history: deleting it loses all previous records, and without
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
    const lock = new DatabaseSync(resolve(this.stateRoot, 'executor.lock.sqlite'))
    try {
      lock.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      lock.close()
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) throw new Error('Another Executor owns this state directory.')
      throw error
    }
    process.once('exit', () => lock.close())
  }

  // Serialize retries by Call identity so each attempt checks committed history with its own authorization.
  once<T>(workspaceId: string, callId: string, _digest: string, action: () => Promise<T>): Promise<T> {
    if (!validWorkspace(workspaceId)) return Promise.reject(new RequestError('Workspace id is invalid.'))
    const key = JSON.stringify([workspaceId, callId])
    const previous = this.#inflight.get(key) ?? Promise.resolve()
    const running = previous.then(action, action)
    this.#inflight.set(key, running)
    return running.finally(() => { if (this.#inflight.get(key) === running) this.#inflight.delete(key) })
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

  serializeBatch<T>(paths: string[], action: () => Promise<T>): Promise<T> {
    const keys = paths.map(pathKey).sort()
    if (new Set(keys).size !== keys.length) throw new RequestError('Patch targets must be distinct.', 'conflict')
    const lock = (i: number): Promise<T> => {
      const key = keys[i]
      return key === undefined ? action() : this.#serializeKey(key, () => lock(i + 1))
    }
    return lock(0)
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
    if (stored.status === 'COMMITTED') await Promise.all(stored.files.map(file => historyPath(file.absolutePath, validate)))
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
  // queue, not in the RPC. Core alone decides when to remove Call history.
  delete(workspaceId: string, callIds: readonly string[], authorize: () => void = () => undefined): Promise<{ readonly deleted: number; readonly missing: number }> {
    return this.#withLock(workspaceId, () => { authorize(); return this.#delete(workspaceId, callIds, authorize) })
  }

  async #prepare(workspaceId: string, callId: string, changes: readonly PendingChange[], request: { readonly digest: string; readonly reply: ReplyValue } | null): Promise<ChangeRecord> {
    if (!valid(callId)) throw new RequestError('Call id is invalid.')
    const repository = await this.#repository(workspaceId)
    const sequence = await this.#nextSequence(workspaceId, repository)
    const blobs = new Map<string, Buffer>()
    const register = (bytes: Buffer | null): string | null => {
      if (bytes === null) return null
      const oid = blobId(repository.hash, bytes)
      blobs.set(oid, bytes)
      return oid
    }
    const files = changes.map((change, ordinal) => ({
      ordinal,
      absolutePath: change.absolutePath,
      rootPath: change.rootPath,
      existedBefore: change.before !== null,
      beforeOid: register(change.before),
      afterOid: register(change.after)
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
  // matching beforeOid means it did not. Other outcomes stay unknown.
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
  // by a UI without taking the Workspace lock or amending records.
  async #statusOf(record: ChangeRecord, paths: readonly string[]): Promise<ChangeRecord> {
    if (record.status !== 'PREPARED') return record
    if (paths.length !== record.files.length) throw new Error('Prepared history paths were not validated.')
    const repository = await this.#repository(record.workspaceId)
    const observed = await Promise.all(paths.map(path => currentOid(repository.hash, path)))
    const after = record.files.every((file, index) => observed[index] === file.afterOid)
    const before = record.files.every((file, index) => observed[index] === file.beforeOid)
    return { ...record, status: after ? 'COMMITTED' : before ? 'ABORTED' : 'UNKNOWN' }
  }

  // Read both sides from immutable history, even if another edit has since changed the file.
  async describe(workspaceId: string, callIds: readonly string[], validate: (absolutePath: string) => Promise<string>, previewPath?: string): Promise<DescribeOutcome> {
    const ids = [...new Set(callIds)]
    if (previewPath !== undefined && ids.length !== 1) throw new RequestError('A file preview requires a single Call.')
    const calls: DescribedCall[] = []
    let preview: FileHistoryPreview | undefined
    for (const callId of ids) {
      const record = await this.read(workspaceId, callId)
      if (record === null) {
        calls.push({ callId, found: false, status: '', sequence: 0, paths: [] })
        continue
      }
      const paths = await Promise.all(record.files.map(file => historyPath(file.absolutePath, validate)))
      const { status, sequence } = await this.#statusOf(record, paths)
      calls.push({ callId, found: true, status, sequence, paths })
      if (previewPath === undefined) continue
      const change = record.files[paths.indexOf(previewPath)]
      if (!change) continue
      const part = async (oid: string | null) => {
        const bytes = oid === null ? null : await this.readBlob(workspaceId, oid)
        if (oid !== null && bytes === null) throw new Error('File history content is missing.')
        return previewText(bytes)
      }
      const before = await part(change.beforeOid)
      const after = await part(change.afterOid)
      const binary = before.binary || after.binary
      preview = {
        path: previewPath, beforeHash: change.beforeOid ?? '', afterHash: change.afterOid ?? '',
        beforeText: binary ? '' : before.text, afterText: binary ? '' : after.text, binary,
        truncated: before.truncated || after.truncated, beforeExists: change.beforeOid !== null, afterExists: change.afterOid !== null
      }
    }
    if (previewPath !== undefined && !preview) throw new RequestError('The preview path is not recorded for this Call.')
    return { calls, ...(preview === undefined ? {} : { preview }) }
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
  // status transitions and gc. `git fast-import` sets refs without compare-and-swap, so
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

  // The per-Workspace sequence orders changes independently of Core's clock. Callers hold the Workspace lock, so the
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
  return createHash(hash).update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')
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
    && Object.entries(value).every(([key, entry]: [string, unknown]) => key === 'files'
      ? Array.isArray(entry) && entry.every((file: unknown) => typeof file === 'object' && file !== null && !Array.isArray(file) && Object.values(file).every(isScalar))
      : isScalar(entry))
}

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

async function read(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

function missing(error: unknown): boolean {
  return code(error) === 'ENOENT'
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
