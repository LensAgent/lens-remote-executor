import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

/** One append-only segment per process. Local integrity evidence, not tamper-proof storage. */
export class AuditLog {
  #tail: Promise<void> = Promise.resolve()
  #failure: unknown
  #sequence = 0
  #previousHash: string | null = null

  private constructor(readonly handle: FileHandle, readonly segmentId: string) {}

  static async create(directory: string): Promise<AuditLog> {
    await mkdir(directory, { recursive: true })
    const id = randomUUID()
    return new AuditLog(await open(join(directory, `${id}.jsonl`), 'ax', 0o600), id)
  }

  append(event: Readonly<Record<string, unknown>>): Promise<void> {
    const operation = this.#tail.then(async () => {
      if (this.#failure !== undefined) throw new Error('Audit storage is unavailable.')
      const record = {
        ...event, schema_version: 1, source: 'executor_observed', segment_id: this.segmentId,
        sequence: this.#sequence + 1, recorded_at: new Date().toISOString(), previous_hash: this.#previousHash
      }
      const hash = createHash('sha256').update(JSON.stringify(record)).digest('hex')
      await this.handle.appendFile(`${JSON.stringify({ ...record, hash })}\n`, 'utf8')
      await this.handle.sync()
      this.#sequence += 1
      this.#previousHash = hash
    })
    this.#tail = operation.catch((error: unknown) => { this.#failure = error })
    return operation
  }

  async close(): Promise<void> {
    await this.#tail
    await this.handle.close()
  }
}
