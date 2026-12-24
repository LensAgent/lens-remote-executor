import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { processEnvironment } from './execution/process.js'
import { openRegularFile, writeAtomic } from './filesystem.js'
import type { IdleMaintenance } from './idle-maintenance.js'
import { isMissing, isSqliteBusy, pathKey } from './path-utils.js'
import { RequestError } from './request-error.js'

// Executor-local Git-backed File History.
//
// Storage is one bare Git repository per Workspace, outside the Workspace itself, so it never
// interacts with the user's own .git, index, branches or .gitignore. Each Call becomes one commit
// whose tree holds a meta.json blob plus the before/after blobs, reachable from refs/lens/calls/<call-id>.
// File bytes and metadata use native Git blobs (storage version 3).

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

const NON_REGULAR_SENTINEL = 'non-regular-file'
const NO_HOOKS_PATH = process.platform === 'win32' ? '\\\\.\\NUL' : '/dev/null'
const WINDOWS_RESERVED_ID = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu

// Identifiers arrive from Core and are used as a directory name and a Git ref component, so they
// are validated rather than trusted: single path segment, no leading dot, no '..', no trailing dot
// or '.lock' suffix (rejected by Git ref format / stripped by Windows), or Windows device name.
function valid(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value)
    && !value.includes('..')
    && !value.endsWith('.')
    && !value.toLowerCase().endsWith('.lock')
    && (process.platform !== 'win32' || !WINDOWS_RESERVED_ID.test(value))
}

function validWorkspace(value: string): boolean {
  if (!valid(value)) return false
  // Core generates lowercase workspace UUIDs. Require one spelling on Windows
  // rather than folding lock/cache keys across potentially case-sensitive folders.
  return process.platform !== 'win32' || value === value.toLowerCase()
}

export class FileHistory {
  readonly #repositories = new Map<string, Promise<Repository>>()
  readonly #locks = new Map<string, Promise<void>>()
  readonly #inflight = new Map<string, Promise<unknown>>()
  readonly #paths = new Map<string, Promise<void>>()
  #lockDb: DatabaseSync | undefined

  constructor(readonly stateRoot: string, readonly maintenance?: IdleMaintenance) {}

  /** Register existing stores so a restart cannot strand unreferenced objects. */
  async initialize(): Promise<void> {
    if (this.maintenance === undefined) return
    let entries
    try { entries = await readdir(resolve(this.stateRoot, 'workspaces'), { withFileTypes: true }) }
    catch (error) { if (isMissing(error)) return; throw error }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && validWorkspace(entry.name) && await exists(this.#gitDir(entry.name))) {
        this.#touchWorkspace(entry.name, true)
      }
    }
  }

  async identity(): Promise<{ readonly directory: string; readonly id: string; readonly createdAt: string }> {
    const path = resolve(this.stateRoot, 'state.json')
    const existing = await readOptionalFile(path)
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
    await writeAtomic(path, Buffer.from(`${JSON.stringify(created, null, 2)}\n`, 'utf8'), false, () => undefined, 0o600)
    return { directory: this.stateRoot, ...created }
  }

  async lock(): Promise<void> {
    await mkdir(this.stateRoot, { recursive: true })
    const lock = new DatabaseSync(resolve(this.stateRoot, 'executor.lock.sqlite'))
    try {
      lock.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      lock.close()
      if (isSqliteBusy(error)) throw new Error('Another Executor owns this state directory.')
      throw error
    }
    this.#lockDb = lock
    process.once('exit', () => this.close())
  }

  close(): void {
    const lock = this.#lockDb
    this.#lockDb = undefined
    if (lock !== undefined) {
      try { lock.close() } catch { /* already closed */ }
    }
  }

  // Serialize retries by Call identity so each attempt checks committed history with its own authorization.
  once<T>(workspaceId: string, callId: string, action: () => Promise<T>): Promise<T> {
    if (!validWorkspace(workspaceId)) return Promise.reject(new RequestError('Workspace id is invalid.'))
    const key = JSON.stringify([workspaceId, callId])
    const previous = this.#inflight.get(key) ?? Promise.resolve()
    const running = previous.then(action, action)
    this.#inflight.set(key, running)
    return running.finally(() => { if (this.#inflight.get(key) === running) this.#inflight.delete(key) })
  }

  // Serializes the whole read-record-write sequence for one file, keyed by canonical path.
  // Nested under this, prepare/markCommitted take the per-Workspace lock (always path-then-Workspace).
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

  prepare(workspaceId: string, callId: string, changes: readonly PendingChange[], request: { readonly digest: string; readonly reply: ReplyValue } | null = null): Promise<ChangeRecord> {
    return this.#withLock(workspaceId, () => this.#prepare(workspaceId, callId, changes, request))
  }

  async replay(workspaceId: string, callId: string, digest: string, validate: (absolutePath: string) => Promise<string>): Promise<ReplyValue | null> {
    if (!await exists(this.#gitDir(workspaceId))) return null
    const stored = await this.read(workspaceId, callId)
    if (stored === null) return null
    if (stored.requestDigest === '' || stored.reply === null) return null
    if (stored.requestDigest !== digest) throw new RequestError(`Call ${callId} was already recorded with different arguments.`, 'conflict')
    if (stored.status === 'COMMITTED') await Promise.all(stored.files.map(file => historyPath(file.absolutePath, validate)))
    const resolved = await this.resolvePending(stored, validate)
    if (resolved.status === 'COMMITTED') return resolved.reply
    if (resolved.status === 'ABORTED') return null
    throw new RequestError(`Call ${callId} has an unresolved history record; refusing to guess whether it was applied.`, 'failed_precondition')
  }

  markCommitted(record: ChangeRecord): Promise<void> {
    return this.#withLock(record.workspaceId, () => this.#restatus(record, 'COMMITTED'))
  }

  markAborted(record: ChangeRecord): Promise<void> {
    return this.#withLock(record.workspaceId, () => this.#restatus(record, 'ABORTED'))
  }

  delete(workspaceId: string, callIds: readonly string[], authorize: () => void = () => undefined): Promise<{ readonly deleted: number; readonly missing: number }> {
    return this.#withLock(workspaceId, () => { authorize(); return this.#delete(workspaceId, callIds, authorize) }, true)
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

  resolvePending(record: ChangeRecord, validate: (absolutePath: string) => Promise<string>): Promise<ChangeRecord> {
    if (record.status !== 'PREPARED') return Promise.resolve(record)
    return this.#withLock(record.workspaceId, async () => {
      // Re-read inside the workspace lock so a concurrent DeleteCallHistory cannot be resurrected.
      const current = await this.read(record.workspaceId, record.callId)
      if (current === null) return { ...record, status: 'ABORTED' }
      if (current.status !== 'PREPARED') return current
      const paths = await Promise.all(current.files.map(file => historyPath(file.absolutePath, validate)))
      return this.#resolvePending(current, paths)
    })
  }

  async #resolvePending(record: ChangeRecord, paths: readonly string[]): Promise<ChangeRecord> {
    const resolved = await this.#statusOf(record, paths)
    if (resolved.status !== record.status) await this.#restatus(record, resolved.status)
    return resolved
  }

  async #statusOf(record: ChangeRecord, paths: readonly string[]): Promise<ChangeRecord> {
    if (record.status !== 'PREPARED') return record
    if (paths.length !== record.files.length) throw new Error('Prepared history paths were not validated.')
    const repository = await this.#repository(record.workspaceId)
    const observed = await Promise.all(paths.map(path => currentOid(repository.hash, path)))
    const after = record.files.every((file, index) => observed[index] === file.afterOid)
    const before = record.files.every((file, index) => observed[index] === file.beforeOid)
    return { ...record, status: after ? 'COMMITTED' : before ? 'ABORTED' : 'UNKNOWN' }
  }

  // Read both sides from immutable history, batching all Git ref/blob lookups into two spawns.
  async describe(workspaceId: string, callIds: readonly string[], validate: (absolutePath: string) => Promise<string>, previewPath?: string): Promise<DescribeOutcome> {
    const ids = [...new Set(callIds)]
    if (previewPath !== undefined && ids.length !== 1) throw new RequestError('A file preview requires a single Call.')
    for (const callId of ids) {
      if (!valid(callId)) throw new RequestError('Call id is invalid.')
    }
    const records = await this.#readMany(workspaceId, ids)
    const calls: DescribedCall[] = []
    let preview: FileHistoryPreview | undefined
    for (const callId of ids) {
      const record = records.get(callId) ?? null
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

  async #readMany(workspaceId: string, ids: readonly string[]): Promise<Map<string, ChangeRecord>> {
    const result = new Map<string, ChangeRecord>()
    if (ids.length === 0) return result
    if (!await exists(this.#gitDir(workspaceId))) return result
    this.#touchWorkspace(workspaceId)
    const repository = await this.#repository(workspaceId)
    if (ids.length === 1) {
      const only = ids[0]
      if (only === undefined) return result
      const record = await this.read(workspaceId, only)
      if (record !== null) result.set(only, record)
      return result
    }
    const listed = await git(repository.gitDir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/lens/calls/'])
    const commits = new Map<string, string>()
    for (const line of listed.toString('utf8').split(/\r?\n/u)) {
      const space = line.indexOf(' ')
      if (space <= 0) continue
      commits.set(line.slice(0, space), line.slice(space + 1))
    }
    const present: { callId: string; spec: string }[] = []
    for (const callId of ids) {
      const commit = commits.get(reference(callId))
      if (commit !== undefined) present.push({ callId, spec: `${commit}:meta.json` })
    }
    if (present.length === 0) return result
    const blobs = await this.#objects(repository, present.map(entry => entry.spec))
    for (let i = 0; i < present.length; i++) {
      const raw = blobs[i]
      const entry = present[i]
      if (raw === null || raw === undefined || entry === undefined) throw new Error('A history record has an unsupported or damaged layout.')
      result.set(entry.callId, asRecord(raw))
    }
    return result
  }

  async #delete(workspaceId: string, callIds: readonly string[], authorize: () => void): Promise<{ readonly deleted: number; readonly missing: number }> {
    const uniqueIds = [...new Set(callIds)]
    for (const callId of uniqueIds) {
      if (!valid(callId)) throw new RequestError('Call id is invalid.')
    }
    const gitDir = this.#gitDir(workspaceId)
    if (!await exists(gitDir)) return { deleted: 0, missing: uniqueIds.length }
    const repository = await this.#repository(workspaceId)
    const listed = await git(repository.gitDir, ['for-each-ref', '--format=%(refname)', 'refs/lens/calls/'])
    const present = new Set(listed.toString('utf8').split(/\r?\n/u).filter((line) => line.length > 0))
    const removable = uniqueIds.filter((callId) => present.has(reference(callId)))
    if (removable.length === 0) return { deleted: 0, missing: uniqueIds.length }
    const staging = (await git(repository.gitDir, ['for-each-ref', '--format=%(refname)', 'refs/lens/staging/'])).toString('utf8')
      .split(/\r?\n/u).filter((line) => line.length > 0)
    const commands = [...removable.map((callId) => `delete ${reference(callId)}\n`), ...staging.map((ref) => `delete ${ref}\n`)].join('')
    authorize()
    await git(repository.gitDir, ['update-ref', '--stdin'], Buffer.from(commands, 'utf8'))
    this.#touchWorkspace(workspaceId, true)
    return { deleted: removable.length, missing: uniqueIds.length - removable.length }
  }

  #touchWorkspace(workspaceId: string, wrote = false): void {
    const maintenance = this.maintenance
    if (maintenance === undefined) return
    const key = this.#gitDir(workspaceId)
    if (wrote) {
      maintenance.track(key, current => this.#withLock(workspaceId, async () => {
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

  #withLock<T>(workspaceId: string, action: () => Promise<T>, background = false): Promise<T> {
    if (!validWorkspace(workspaceId)) return Promise.reject(new RequestError('Workspace id is invalid.'))
    if (!background) this.#touchWorkspace(workspaceId, true)
    const previous = this.#locks.get(workspaceId) ?? Promise.resolve()
    const next = previous.then(action, action).finally(() => {
      if (!background) this.maintenance?.touch(this.#gitDir(workspaceId))
    })
    const guard = next.then(() => undefined, () => undefined)
    this.#locks.set(workspaceId, guard)
    void guard.then(() => {
      if (this.#locks.get(workspaceId) === guard) this.#locks.delete(workspaceId)
    })
    return next
  }

  async #restatus(record: ChangeRecord, status: ChangeStatus): Promise<void> {
    if (record.status === status) return
    const repository = await this.#repository(record.workspaceId)
    await this.#write(repository, { ...record, status }, new Map(), true)
  }

  // One fast-import invocation writes every blob, the tree and the commit to a staging ref; a second,
  // atomic `update-ref --stdin` moves the real ref under compare-and-swap and drops the staging ref.
  async #write(repository: Repository, record: ChangeRecord, blobs: ReadonlyMap<string, Buffer>, mustExist = false): Promise<void> {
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
    if (mustExist && expected === null) return
    parts.push(Buffer.from(`commit ${staging}\ncommitter Lens Executor <lens@localhost> ${Math.floor(Date.now() / 1000)} +0000\n`, 'utf8'))
    parts.push(frame(Buffer.from(`${record.status} ${record.callId}\n`, 'utf8')))
    parts.push(Buffer.from(expected === null ? 'deleteall\n' : `from ${expected}\n`, 'utf8'))
    parts.push(Buffer.from(`M 100644 :${metaMark} meta.json\n`, 'utf8'))
    for (const file of record.files) {
      if (file.beforeOid !== null) parts.push(Buffer.from(`M 100644 ${entry(marks, file.beforeOid)} ${file.ordinal}.before\n`, 'utf8'))
      if (file.afterOid !== null) parts.push(Buffer.from(`M 100644 ${entry(marks, file.afterOid)} ${file.ordinal}.after\n`, 'utf8'))
    }
    parts.push(Buffer.from('\ndone\n', 'utf8'))
    // --force overwrites any leftover staging ref from an interrupted prior crash; the live ref
    // remains protected by the atomic compare-and-swap below.
    await git(repository.gitDir, ['fast-import', '--done', '--quiet', '--force'], Buffer.concat(parts))
    const commands = `update ${ref} ${staging} ${expected ?? ''}\ndelete ${staging}\n`
    try {
      await git(repository.gitDir, ['update-ref', '--stdin'], Buffer.from(commands, 'utf8'))
    } catch (error) {
      await git(repository.gitDir, ['update-ref', '-d', staging]).catch(() => undefined)
      throw new Error(`The history ref for ${record.callId} changed concurrently: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async #refValue(repository: Repository, ref: string): Promise<string | null> {
    const result = await runGit(['--git-dir', repository.gitDir, 'rev-parse', '--verify', '--quiet', ref])
    const value = result.stdout.toString('utf8').trim()
    return result.code === 0 && value.length > 0 ? value : null
  }

  async #object(repository: Repository, name: string): Promise<Buffer | null> {
    const [blob] = await this.#objects(repository, [name])
    return blob ?? null
  }

  async #objects(repository: Repository, names: readonly string[]): Promise<(Buffer | null)[]> {
    const input = Buffer.from(names.map(name => `${name}\n`).join(''), 'utf8')
    const result = await runGit(['--git-dir', repository.gitDir, 'cat-file', '--batch'], input)
    if (result.code !== 0) throw new Error(`git cat-file failed: ${result.stderr.trim()}`)
    const out = result.stdout
    const blobs: (Buffer | null)[] = []
    let cursor = 0
    for (let i = 0; i < names.length; i++) {
      const headerEnd = out.indexOf(0x0a, cursor)
      if (headerEnd < 0) throw new Error('git cat-file returned no header.')
      const fields = out.subarray(cursor, headerEnd).toString('utf8').split(' ')
      cursor = headerEnd + 1
      if (fields[1] === undefined || fields[1] === 'missing') {
        blobs.push(null)
        continue
      }
      if (fields[1] !== 'blob') throw new Error('git cat-file returned a non-blob object.')
      const size = Number(fields[2])
      if (!Number.isSafeInteger(size) || size < 0 || cursor + size > out.length) {
        throw new Error('git cat-file returned an invalid size.')
      }
      blobs.push(out.subarray(cursor, cursor + size))
      cursor += size + 1 // trailing LF emitted by cat-file --batch
    }
    return blobs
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

  async #nextSequence(workspaceId: string, repository: Repository): Promise<number> {
    const path = resolve(this.stateRoot, 'workspaces', workspaceId, 'sequence')
    const stored = await readOptionalFile(path)
    if (stored === null) {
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
  const existing = await runGit(['--git-dir', gitDir, 'rev-parse', '--show-object-format'])
  if (existing.code === 0) {
    const version = await runGit(['--git-dir', gitDir, 'config', '--get', 'lens.storageVersion'])
    if (version.code !== 0 || version.stdout.toString('utf8').trim() !== '3') {
      throw new Error('Unsupported file history storage format; expected native Git storage version 3. Use a new state directory.')
    }
  }
  if (existing.code !== 0) {
    if (!create) throw new Error('File history repository is unavailable for maintenance.')
    const sha256 = await runGit(['init', '--bare', '--quiet', '--object-format=sha256', gitDir])
    if (sha256.code !== 0) {
      const plain = await runGit(['init', '--bare', '--quiet', gitDir])
      if (plain.code !== 0) throw new Error(`git init failed: ${plain.stderr.trim() || 'is git installed?'}`)
    }
    await git(gitDir, ['config', 'gc.auto', '0'])
    await git(gitDir, ['config', 'lens.storageVersion', '3'])
  }
  const format = (existing.code === 0 ? existing : await runGit(['--git-dir', gitDir, 'rev-parse', '--show-object-format'])).stdout.toString('utf8').trim()
  if (format !== 'sha1' && format !== 'sha256') throw new Error(`Unsupported Git object format '${format}'.`)
  return { gitDir, hash: format }
}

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
    if (!truncated) return { text: decoder.decode(bytes), binary: false, truncated: false }
    // Validate the full blob for UTF-8 in bounded chunks while retaining only the first 128 KiB.
    const prefix = decoder.decode(bytes.subarray(0, limit), { stream: true })
    for (let offset = limit; offset < bytes.length; offset += 256 * 1024) {
      const end = Math.min(bytes.length, offset + 256 * 1024)
      decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length })
    }
    return { text: prefix, binary: false, truncated: true }
  } catch {
    return { text: '', binary: true, truncated }
  }
}

async function currentOid(hash: 'sha1' | 'sha256', path: string): Promise<string | null> {
  let info
  try { info = await lstat(path) }
  catch (error) { if (isMissing(error)) return null; throw error }
  if (!info.isFile()) return NON_REGULAR_SENTINEL
  let handle
  try { handle = await openRegularFile(path) }
  catch (error) {
    if (error instanceof RequestError && error.kind === 'not_found') return null
    if (error instanceof RequestError && error.kind === 'invalid_argument') return NON_REGULAR_SENTINEL
    throw error
  }
  try {
    const bytes = await handle.readFile()
    return blobId(hash, bytes)
  } finally {
    await handle.close()
  }
}

function entry(marks: ReadonlyMap<string, number>, oid: string): string {
  const mark = marks.get(oid)
  return mark === undefined ? oid : `:${mark}`
}

async function historyPath(path: string, validate: (absolutePath: string) => Promise<string>): Promise<string> {
  const resolved = await validate(path)
  if (pathKey(resolved) !== pathKey(path)) throw new RequestError('A recorded file now resolves to a different path.', 'conflict')
  return resolved
}

function reference(callId: string): string {
  return `refs/lens/calls/${callId}`
}

function frame(bytes: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`data ${bytes.byteLength}\n`, 'utf8'), bytes])
}

async function git(gitDir: string, args: readonly string[], input?: Buffer): Promise<Buffer> {
  const result = await runGit(['--git-dir', gitDir, ...args], input)
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${result.stderr.trim() || 'is git installed?'}`)
  return result.stdout
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const base = processEnvironment()
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (!key.toUpperCase().startsWith('GIT_')) clean[key] = value
  }
  clean.GIT_CONFIG_NOSYSTEM = '1'
  clean.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  clean.GIT_TERMINAL_PROMPT = '0'
  return clean
}

function runGit(args: readonly string[], input?: Buffer): Promise<{ readonly code: number; readonly stdout: Buffer; readonly stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn('git', ['-c', `core.hooksPath=${NO_HOOKS_PATH}`, ...args], {
      shell: false,
      windowsHide: true,
      env: gitEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe']
    })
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
  const status = fields.status
  const validRecord = typeof fields.callId === 'string'
    && typeof fields.workspaceId === 'string'
    && Number.isSafeInteger(fields.sequence) && (fields.sequence as number) > 0
    && typeof status === 'string' && ['PREPARED', 'COMMITTED', 'ABORTED', 'UNKNOWN'].includes(status)
    && Array.isArray(fields.files)
    && fields.files.every(isFileChange)
    && typeof fields.requestDigest === 'string'
    && (fields.reply === null || isReply(fields.reply))
  if (!validRecord) throw new Error('A history record is invalid.')
  return value as ChangeRecord
}

function isFileChange(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const file = value as Record<string, unknown>
  if (!Number.isSafeInteger(file.ordinal) || (file.ordinal as number) < 0 || typeof file.absolutePath !== 'string'
    || typeof file.rootPath !== 'string' || typeof file.existedBefore !== 'boolean') return false
  for (const side of ['before', 'after']) {
    const oid = file[`${side}Oid`]
    if (oid !== null && (typeof oid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid))) return false
  }
  return file.existedBefore === (file.beforeOid !== null)
}

function isReply(value: unknown): value is ReplyValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([key, entryValue]: [string, unknown]) => key === 'files'
      ? Array.isArray(entryValue) && entryValue.every((file: unknown) => typeof file === 'object' && file !== null && !Array.isArray(file) && Object.values(file).every(isScalar))
      : isScalar(entryValue))
}

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

async function readOptionalFile(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
