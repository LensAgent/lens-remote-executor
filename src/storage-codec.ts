import { constants, zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib'

const params = { [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_checksumFlag]: 1 }

/** Business payloads are native zstd frames, with an integrity checksum. */
export function encodeBytes(bytes: Uint8Array): Buffer {
  return zstdCompressSync(bytes, { params })
}

/** Background work runs in the native thread pool, never synchronous compression in a timer. */
export function encodeBytesAsync(bytes: Uint8Array): Promise<Buffer> {
  return new Promise((accept, reject) => {
    zstdCompress(bytes, { params }, (error, compressed) => error === null ? accept(compressed) : reject(error))
  })
}

export function decodeBytesAsync(bytes: Uint8Array, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return Promise.reject(new RangeError('Invalid storage decode limit.'))
  assertCompleteFrame(bytes)
  return new Promise((accept, reject) => {
    zstdDecompress(bytes, { maxOutputLength: Math.max(1, maxBytes) }, (error, decoded) => {
      if (error !== null) reject(error)
      else if (decoded.length > maxBytes) reject(new RangeError('The storage payload exceeds the decode limit.'))
      else accept(decoded)
    })
  })
}

export function decodeBytes(bytes: Uint8Array, maxBytes = 256 * 1024 * 1024): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('The storage decode limit must be a nonnegative safe integer.')
  assertCompleteFrame(bytes)
  const decoded = zstdDecompressSync(bytes, { maxOutputLength: Math.max(1, maxBytes) })
  if (decoded.length > maxBytes) throw new RangeError('The storage payload exceeds the decode limit.')
  return decoded
}

/** Native zstd can accept a frame with a truncated checksum; verify its full boundary first. */
function assertCompleteFrame(bytes: Uint8Array): void {
  const frame = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (frame.length < 6 || frame.readUInt32LE(0) !== 0xfd2fb528) {
    throw new Error('Unsupported storage format: expected a checksummed zstd frame.')
  }
  const descriptor = frame[4] as number
  if ((descriptor & 0x08) !== 0 || (descriptor & 0x04) === 0) throw new Error('A storage zstd frame must include its checksum and use a supported header.')
  const singleSegment = (descriptor & 0x20) !== 0
  const sizeFlag = descriptor >>> 6
  const dictionaryFlag = descriptor & 3
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 2 ** sizeFlag
  let offset = 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  let last = false
  while (!last) {
    if (offset + 3 > frame.length) throw new Error('A storage zstd frame is truncated.')
    const header = frame.readUIntLE(offset, 3)
    offset += 3
    last = (header & 1) !== 0
    const type = (header >>> 1) & 3
    if (type === 3) throw new Error('A storage zstd block type is invalid.')
    offset += type === 1 ? 1 : header >>> 3
    if (offset > frame.length) throw new Error('A storage zstd block is truncated.')
  }
  if (offset + 4 !== frame.length) throw new Error('A storage zstd frame is truncated or has trailing bytes.')
}

export function encodeJson(value: unknown): Buffer {
  return encodeBytes(Buffer.from(JSON.stringify(value), 'utf8'))
}

export function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decodeBytes(bytes))) as unknown
}
