import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, rename, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { LOG_MAGIC, sealCompressedLog, writeBlocks } from './compressed-log.js'

/** One append-only segment per process. Local integrity evidence, not tamper-proof storage. */
export class AuditLog {
  #tail: Promise<void> = Promise.resolve()
  #failure: unknown
  #sequence = 0
  #previousHash: string | null = null
  #closed = false
  #path: string

  private constructor(readonly handle: FileHandle, readonly segmentId: string, path: string) { this.#path = path }

  get path(): string { return this.#path }

  static async create(directory: string): Promise<AuditLog> {
    await mkdir(directory, { recursive: true })
    if ((await readdir(directory)).some(name => name.endsWith('.jsonl'))) {
      throw new Error('Unsupported audit storage format; use a new audit directory.')
    }
    const id = randomUUID()
    const path = join(directory, `${id}.active.zlog`)
    const handle = await open(path, 'ax', 0o600)
    try { await handle.writeFile(LOG_MAGIC); await handle.sync() }
    catch (error) { await handle.close(); throw error }
    return new AuditLog(handle, id, path)
  }

  append(event: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Audit storage is closed.'))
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
    await this.#tail
    await this.handle.close()
    if (this.#failure !== undefined) throw new Error('Audit storage is unavailable.', { cause: this.#failure })
    await sealCompressedLog(this.path)
    const sealed = this.path.replace(/\.active\.zlog$/u, '.zlog')
    await rename(this.path, sealed)
    this.#path = sealed
  }
}
