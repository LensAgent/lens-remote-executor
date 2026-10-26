import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readdir, rename, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { LOG_MAGIC, coolCompressedLog, writeBlocks } from './compressed-log.js'
import type { IdleMaintenance } from './idle-maintenance.js'
import { publishReplacement, unchanged, type Replacement } from './storage-rewrite.js'

/** One append-only segment per process. Local integrity evidence, not tamper-proof storage. */
export class AuditLog {
  #tail: Promise<void> = Promise.resolve()
  #failure: unknown
  #sequence = 0
  #previousHash: string | null = null
  #closed = false
  #path: string
  #handle: FileHandle
  readonly #activityKey: string

  private constructor(handle: FileHandle, readonly segmentId: string, path: string, readonly maintenance?: IdleMaintenance) {
    this.#handle = handle
    this.#path = path
    this.#activityKey = path.replace(/\.active\.zlog$/u, '.zlog')
    this.#track()
  }

  get path(): string { return this.#path }
  get handle(): FileHandle { return this.#handle }

  static async create(directory: string, maintenance?: IdleMaintenance): Promise<AuditLog> {
    await mkdir(directory, { recursive: true })
    const names = await readdir(directory)
    if (names.some(name => name.endsWith('.jsonl'))) {
      throw new Error('Unsupported audit storage format; use a new audit directory.')
    }
    for (const name of names.filter(entry => entry.endsWith('.zlog'))) {
      const active = name.endsWith('.active.zlog')
      const owner = /\.p([1-9][0-9]*)\.active\.zlog$/u.exec(name)?.[1]
      const eligible = !active || ownerExited(owner)
      // A live writer owns its handle and publication queue. Never replace its inode.
      if (active && owner !== undefined && !eligible) continue
      const path = join(directory, name)
      const file = await open(path, 'r')
      try {
        const magic = Buffer.alloc(8)
        if ((await file.read(magic, 0, 8, 0)).bytesRead !== 8 || !magic.equals(LOG_MAGIC)) throw new Error('Unsupported audit storage format; use a new audit directory.')
      } finally { await file.close() }
      if (eligible) maintenance?.track(path.replace(/\.active\.zlog$/u, '.zlog'), current => coolCompressedLog(path, current))
    }
    const id = randomUUID()
    const path = join(directory, `${id}.p${process.pid}.active.zlog`)
    const handle = await open(path, 'ax', 0o600)
    try { await handle.writeFile(LOG_MAGIC); await handle.sync() }
    catch (error) { await handle.close(); throw error }
    return new AuditLog(handle, id, path, maintenance)
  }

  append(event: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Audit storage is closed.'))
    this.#track()
    const operation = this.#tail.then(async () => {
      if (this.#failure !== undefined) throw new Error('Audit storage is unavailable.')
      const record = {
        ...event, schema_version: 1, source: 'executor_observed', segment_id: this.segmentId,
        sequence: this.#sequence + 1, recorded_at: new Date().toISOString(), previous_hash: this.#previousHash
      }
      const hash = createHash('sha256').update(JSON.stringify(record)).digest('hex')
      await writeBlocks(this.handle, Buffer.from(`${JSON.stringify({ ...record, hash })}\n`, 'utf8'))
      await this.handle.sync()
      this.#sequence += 1
      this.#previousHash = hash
    })
    this.#tail = operation.catch((error: unknown) => { this.#failure = error })
    return operation
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.maintenance?.touch(this.#activityKey)
    await this.#tail
    await this.handle.close()
    if (this.#failure !== undefined) throw new Error('Audit storage is unavailable.', { cause: this.#failure })
    const sealed = this.path.replace(/\.active\.zlog$/u, '.zlog')
    await rename(this.path, sealed)
    this.#path = sealed
    this.#track()
  }

  #track(): void {
    this.maintenance?.track(this.#activityKey, current => coolCompressedLog(this.path, current, replacement => this.#publish(replacement)))
  }

  #publish(replacement: Replacement): Promise<boolean> {
    const operation = this.#tail.then(async () => {
      if (this.#failure !== undefined || !await unchanged(replacement)) return false
      if (!this.#closed) await this.#handle.close()
      let published = false
      let failure: unknown
      try {
        published = publishReplacement(replacement)
      } catch (error) { failure = error }
      if (!this.#closed) {
        try { this.#handle = await open(this.path, constants.O_WRONLY | constants.O_APPEND) }
        catch (error) { this.#failure = error; failure = error }
      }
      if (failure !== undefined) throw new Error('Audit maintenance publication failed.', { cause: failure })
      return published
    })
    this.#tail = operation.then(() => undefined, () => undefined)
    return operation
  }
}

function ownerExited(owner: string | undefined): boolean {
  if (owner === undefined) return false
  const pid = Number(owner)
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH' }
}
