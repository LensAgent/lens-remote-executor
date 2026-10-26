import { open, type FileHandle } from 'node:fs/promises'
import { decodeBytes, encodeBytesAsync } from './storage-codec.js'
import { rewriteStorageFile } from './storage-rewrite.js'

export const OBJECT_MAGIC = Buffer.from('LENSOBJ2', 'ascii')
export const MAX_OBJECT_BYTES = 64 * 1024 * 1024

export function rawObject(bytes: Uint8Array): Buffer {
  if (bytes.byteLength > MAX_OBJECT_BYTES) throw new Error('Storage object exceeds its size limit.')
  return objectEnvelope(bytes, bytes.byteLength, 0)
}

function objectEnvelope(stored: Uint8Array, rawLength: number, encoding: 0 | 1): Buffer {
  const header = Buffer.alloc(16)
  OBJECT_MAGIC.copy(header)
  header.writeUInt32LE(encoding, 8)
  header.writeUInt32LE(rawLength, 12)
  return Buffer.concat([header, stored])
}

async function readEnvelope(file: FileHandle): Promise<{ bytes: Buffer; encoding: number; rawLength: number }> {
  const info = await file.stat()
  if (!info.isFile() || info.size < 16 || info.size > MAX_OBJECT_BYTES + 1024 * 1024) throw new Error('Invalid storage object size.')
  const bytes = Buffer.alloc(info.size)
  let offset = 0
  while (offset < bytes.length) {
    const result = await file.read(bytes, offset, bytes.length - offset, offset)
    if (result.bytesRead === 0) throw new Error('Storage object is truncated.')
    offset += result.bytesRead
  }
  if (!bytes.subarray(0, 8).equals(OBJECT_MAGIC)) throw new Error('Unsupported storage object format.')
  const encoding = bytes.readUInt32LE(8)
  const rawLength = bytes.readUInt32LE(12)
  if ((encoding !== 0 && encoding !== 1) || rawLength > MAX_OBJECT_BYTES) throw new Error('Invalid storage object header.')
  return { bytes: bytes.subarray(16), encoding, rawLength }
}

/** Header and payload use the same open handle even if cooling atomically replaces the path. */
export async function readStoredObject(path: string): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const { bytes, encoding, rawLength } = await readEnvelope(file)
    const raw = encoding === 0 ? bytes : decodeBytes(bytes, rawLength)
    if (raw.length !== rawLength) throw new Error('Storage object original length does not match.')
    return raw
  } finally { await file.close() }
}

export function coolStoredObject(path: string, current: () => boolean): Promise<boolean> {
  return rewriteStorageFile(path, current, async (input, output) => {
    const { bytes, encoding, rawLength } = await readEnvelope(input)
    if (encoding === 1) return false
    if (bytes.length !== rawLength) throw new Error('Storage object original length does not match.')
    if (!current()) return false
    const compressed = await encodeBytesAsync(bytes)
    if (!current()) return false
    await output.writeFile(objectEnvelope(compressed, rawLength, 1))
    return true
  })
}
