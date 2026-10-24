import { randomUUID } from 'node:crypto'
import { open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { encodeBytes, decodeBytes } from './storage-codec.js'

export const LOG_MAGIC = Buffer.from('LENSZLG1', 'ascii')
export const MAX_BLOCK_BYTES = 4 * 1024 * 1024
const MAX_COMPRESSED_BYTES = MAX_BLOCK_BYTES + 64 * 1024

export class CompressedLogError extends Error {
  constructor(readonly reason: 'integrity' | 'limit') { super(`Compressed log ${reason} failure.`) }
}

export async function writeBlocks(file: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_BLOCK_BYTES) {
    const raw = bytes.subarray(offset, offset + MAX_BLOCK_BYTES)
    const compressed = encodeBytes(raw)
    const header = Buffer.alloc(8)
    header.writeUInt32LE(compressed.length, 0)
    header.writeUInt32LE(raw.byteLength, 4)
    await file.writeFile(Buffer.concat([header, compressed]))
  }
}

/** Snapshot the file length so a concurrent append cannot expose a moving tail. */
async function* blocks(file: FileHandle): AsyncGenerator<Buffer, boolean> {
  const info = await file.stat()
  if (!info.isFile()) throw new CompressedLogError('integrity')
  let offset = 0
  const read = async (size: number): Promise<Buffer> => {
    const bytes = Buffer.alloc(size)
    let received = 0
    while (received < size) {
      const result = await file.read(bytes, received, size - received, offset + received)
      if (result.bytesRead === 0) throw new CompressedLogError('integrity')
      received += result.bytesRead
    }
    offset += size
    return bytes
  }
  if (info.size < LOG_MAGIC.length || !(await read(LOG_MAGIC.length)).equals(LOG_MAGIC)) {
    throw new CompressedLogError('integrity')
  }
  while (offset < info.size) {
    if (info.size - offset < 8) return true
    const header = await read(8)
    const compressedLength = header.readUInt32LE(0)
    const rawLength = header.readUInt32LE(4)
    if (compressedLength === 0 || compressedLength > MAX_COMPRESSED_BYTES || rawLength === 0 || rawLength > MAX_BLOCK_BYTES) {
      throw new CompressedLogError('integrity')
    }
    if (info.size - offset < compressedLength) return true
    const compressed = await read(compressedLength)
    let raw: Buffer
    try { raw = decodeBytes(compressed, rawLength) }
    catch { throw new CompressedLogError('integrity') }
    if (raw.length !== rawLength) throw new CompressedLogError('integrity')
    yield raw
  }
  return false
}

export async function readCompressedLog(file: FileHandle, maxDecodedBytes: number): Promise<{ bytes: Buffer; incompleteTail: boolean }> {
  const chunks: Buffer[] = []
  let size = 0
  const stream = blocks(file)
  for (;;) {
    const next = await stream.next()
    if (next.done) return { bytes: Buffer.concat(chunks, size), incompleteTail: next.value }
    size += next.value.length
    if (size > maxDecodedBytes) throw new CompressedLogError('limit')
    chunks.push(next.value)
  }
}

/** Repack a closed segment without changing its filename or logical record bytes. */
export async function sealCompressedLog(path: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const input = await open(path, 'r')
  try {
    const output = await open(temporary, 'wx', 0o600)
    try {
      await output.writeFile(LOG_MAGIC)
      const pending = Buffer.allocUnsafe(MAX_BLOCK_BYTES)
      let used = 0
      const stream = blocks(input)
      for (;;) {
        const next = await stream.next()
        if (next.done) {
          if (next.value) throw new CompressedLogError('integrity')
          break
        }
        for (let offset = 0; offset < next.value.length;) {
          const length = Math.min(MAX_BLOCK_BYTES - used, next.value.length - offset)
          next.value.copy(pending, used, offset, offset + length)
          used += length
          offset += length
          if (used === MAX_BLOCK_BYTES) {
            await writeBlocks(output, pending)
            used = 0
          }
        }
      }
      await writeBlocks(output, pending.subarray(0, used))
      await output.sync()
    } finally { await output.close() }
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  } finally { await input.close() }
  try { await rename(temporary, path) }
  catch (error) { await unlink(temporary).catch(() => undefined); throw error }
}
