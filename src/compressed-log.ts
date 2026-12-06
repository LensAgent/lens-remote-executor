import type { FileHandle } from 'node:fs/promises'
import { encodeBytesAsync, decodeBytes, decodeBytesAsync } from './storage-codec.js'
import { rewriteStorageFile, type Replacement } from './storage-rewrite.js'

export const LOG_MAGIC = Buffer.from('LENSZLG2', 'ascii')
export const MAX_BLOCK_BYTES = 4 * 1024 * 1024
const MAX_COMPRESSED_BYTES = MAX_BLOCK_BYTES + 64 * 1024

export class CompressedLogError extends Error {
  constructor(readonly reason: 'integrity' | 'limit') { super(`Compressed log ${reason} failure.`) }
}

export async function writeBlocks(file: FileHandle, bytes: Uint8Array, encoding: 0 | 1 = 0): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_BLOCK_BYTES) {
    const raw = bytes.subarray(offset, offset + MAX_BLOCK_BYTES)
    const stored = encoding === 0 ? raw : await encodeBytesAsync(raw)
    const header = Buffer.alloc(12)
    header.writeUInt32LE(stored.length, 0)
    header.writeUInt32LE(raw.byteLength, 4)
    header.writeUInt32LE(encoding, 8)
    await file.writeFile(Buffer.concat([header, stored]))
  }
}

/** Snapshot the file length so a concurrent append cannot expose a moving tail. */
async function* blocks(file: FileHandle, background = false, firstBlock = LOG_MAGIC.length, onBlock?: (block: number) => void): AsyncGenerator<Buffer, boolean> {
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
  offset = firstBlock
  while (offset < info.size) {
    onBlock?.(offset)
    if (info.size - offset < 12) return true
    const header = await read(12)
    const compressedLength = header.readUInt32LE(0)
    const rawLength = header.readUInt32LE(4)
    const encoding = header.readUInt32LE(8)
    if (compressedLength === 0 || compressedLength > MAX_COMPRESSED_BYTES || rawLength === 0 || rawLength > MAX_BLOCK_BYTES) {
      throw new CompressedLogError('integrity')
    }
    if ((encoding !== 0 && encoding !== 1) || (encoding === 0 && compressedLength !== rawLength)) throw new CompressedLogError('integrity')
    if (info.size - offset < compressedLength) return true
    const compressed = await read(compressedLength)
    let raw: Buffer
    try { raw = encoding === 0 ? compressed : background ? await decodeBytesAsync(compressed, rawLength) : decodeBytes(compressed, rawLength) }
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

/** Keep only one bounded logical record while validating arbitrarily many physical blocks. */
export interface LogPosition { block: number; offset: number }

export async function* readCompressedLogLines(file: FileHandle, maxLineBytes: number, from?: LogPosition, atLine?: (position: LogPosition) => void): AsyncGenerator<string, boolean> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const pending: Buffer[] = []
  let pendingBytes = 0
  let block = LOG_MAGIC.length
  let start = { block, offset: 0 }
  const stream = blocks(file, false, from?.block, position => { block = position })
  for (;;) {
    const next = await stream.next()
    if (next.done) return next.value || pendingBytes > 0
    const bytes = next.value
    for (let offset = block === from?.block ? from.offset : 0; offset < bytes.length;) {
      if (pendingBytes === 0) start = { block, offset }
      const newline = bytes.indexOf(10, offset)
      const part = bytes.subarray(offset, newline < 0 ? bytes.length : newline)
      pendingBytes += part.length
      if (pendingBytes + (newline < 0 ? 0 : 1) > maxLineBytes) throw new CompressedLogError('limit')
      if (newline < 0) { pending.push(part); break }
      let line: string
      try { line = decoder.decode(pending.length === 0 ? part : Buffer.concat([...pending, part], pendingBytes)) }
      catch { throw new CompressedLogError('integrity') }
      pending.length = 0
      pendingBytes = 0
      atLine?.(start)
      yield line
      offset = newline + 1
    }
  }
}

/** Cooling changes physical encoding, with publication delegated to the writer's serialization. */
export function coolCompressedLog(path: string, current: () => boolean, publish?: (replacement: Replacement) => Promise<boolean>): Promise<boolean> {
  return rewriteStorageFile(path, current, async (input, output) => {
      await output.writeFile(LOG_MAGIC)
      const pending = Buffer.allocUnsafe(MAX_BLOCK_BYTES)
      let used = 0
      const stream = blocks(input, true)
      for (;;) {
        if (!current()) return false
        const next = await stream.next()
        if (next.done) {
          // An interrupted active segment remains intact; never truncate its recovery evidence.
          if (next.value) {
            if (!path.endsWith('.active.zlog')) throw new CompressedLogError('integrity')
            return false
          }
          break
        }
        for (let offset = 0; offset < next.value.length;) {
          const length = Math.min(MAX_BLOCK_BYTES - used, next.value.length - offset)
          next.value.copy(pending, used, offset, offset + length)
          used += length
          offset += length
          if (used === MAX_BLOCK_BYTES) {
            await writeBlocks(output, pending, 1)
            used = 0
          }
        }
      }
      await writeBlocks(output, pending.subarray(0, used), 1)
      return true
  }, publish)
}
