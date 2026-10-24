import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeBytes, encodeJson } from './storage-codec.js'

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
  constructor(readonly directory: string) {}

  async capture(bytes: Uint8Array, range: Omit<EvidenceReceipt, 'evidence_id' | 'content_sha256' | 'returned_bytes'>): Promise<EvidenceReceipt> {
    const id = randomUUID()
    const receipt: EvidenceReceipt = {
      ...range, evidence_id: id, content_sha256: createHash('sha256').update(bytes).digest('hex'), returned_bytes: bytes.byteLength
    }
    this.#ready ??= this.#initialize()
    await this.#ready
    // Never overwrite an existing object. A failed metadata write leaves an unreferenced snapshot,
    // not an apparently valid receipt or a response released without evidence.
    await persist(join(this.directory, `${id}.zst`), encodeBytes(bytes))
    await persist(join(this.directory, `${id}.receipt.json.zst`), encodeJson(receipt))
    return receipt
  }

  async #initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    if ((await readdir(this.directory)).some(name => name.endsWith('.bin') || name.endsWith('.json'))) {
      throw new Error('Unsupported evidence storage format; use a new evidence directory.')
    }
  }
}

async function persist(path: string, bytes: Uint8Array): Promise<void> {
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(bytes); await file.sync() }
  finally { await file.close() }
}
