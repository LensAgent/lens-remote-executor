import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { coolStoredObject, rawObject, readStoredObject } from './stored-object.js'
import type { IdleMaintenance } from './idle-maintenance.js'

export interface EvidenceReceipt {
  readonly evidence_id: string
  readonly content_sha256: string
  readonly returned_bytes: number
  /** A returned payload snapshot, not a whole-source-file version. */
  readonly scope: 'returned_text' | 'returned_image' | 'directory_listing'
  readonly offset: number
  readonly next_offset: number
  readonly source_size_bytes: number
  readonly complete: boolean
}

/** Sensitive snapshots live beside, not inside, the metadata-only audit log. */
export class EvidenceStore {
  #ready: Promise<void> | undefined
  constructor(readonly directory: string, readonly maintenance?: IdleMaintenance) {}

  initialize(): Promise<void> { return this.#ready ??= this.#initialize() }

  async capture(bytes: Uint8Array, range: Omit<EvidenceReceipt, 'evidence_id' | 'content_sha256' | 'returned_bytes'>): Promise<EvidenceReceipt> {
    const id = randomUUID()
    const receipt: EvidenceReceipt = {
      ...range, evidence_id: id, content_sha256: createHash('sha256').update(bytes).digest('hex'), returned_bytes: bytes.byteLength
    }
    await this.initialize()
    // Never overwrite an existing object. A failed metadata write leaves an unreferenced snapshot,
    // not an apparently valid receipt or a response released without evidence.
    const payloadPath = join(this.directory, `${id}.blob`)
    const receiptPath = join(this.directory, `${id}.receipt.blob`)
    await persist(payloadPath, rawObject(bytes))
    await persist(receiptPath, rawObject(Buffer.from(JSON.stringify(receipt), 'utf8')))
    this.#track(payloadPath)
    this.#track(receiptPath)
    return receipt
  }

  async read(id: string): Promise<{ bytes: Buffer; receipt: EvidenceReceipt }> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id)) throw new Error('Invalid evidence id.')
    await this.initialize()
    const payloadPath = join(this.directory, `${id}.blob`)
    const receiptPath = join(this.directory, `${id}.receipt.blob`)
    this.maintenance?.touch(payloadPath)
    this.maintenance?.touch(receiptPath)
    const bytes = await readStoredObject(payloadPath)
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readStoredObject(receiptPath)))
    if (value === null || typeof value !== 'object') throw new Error('Invalid evidence receipt.')
    const receipt = value as EvidenceReceipt
    if (receipt.evidence_id !== id || receipt.returned_bytes !== bytes.length
      || receipt.content_sha256 !== createHash('sha256').update(bytes).digest('hex')
      || !['returned_text', 'returned_image', 'directory_listing'].includes(receipt.scope)
      || typeof receipt.complete !== 'boolean'
      || ![receipt.offset, receipt.next_offset, receipt.source_size_bytes].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('Evidence content does not match its receipt.')
    }
    return { bytes, receipt }
  }

  async #initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const names = await readdir(this.directory)
    if (names.some(name => name.endsWith('.bin') || name.endsWith('.json') || name.endsWith('.zst'))) {
      throw new Error('Unsupported evidence storage format; use a new evidence directory.')
    }
    for (const name of names.filter(entry => entry.endsWith('.blob'))) this.#track(join(this.directory, name))
  }

  #track(path: string): void { this.maintenance?.track(path, current => coolStoredObject(path, current)) }
}

async function persist(path: string, bytes: Uint8Array): Promise<void> {
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(bytes); await file.sync() }
  finally { await file.close() }
}
