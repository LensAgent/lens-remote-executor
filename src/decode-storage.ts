import { open, readFile } from 'node:fs/promises'
import { readCompressedLog } from './compressed-log.js'
import { decodeBytes } from './storage-codec.js'

const path = process.argv[2]
if (path === undefined || !/\.(?:zst|zlog)$/u.test(path)) {
  throw new Error('Usage: node dist/decode-storage.js <payload.zst|segment.zlog>')
}
let bytes: Buffer
if (path.endsWith('.zlog')) {
  const file = await open(path, 'r')
  try {
    const decoded = await readCompressedLog(file, 256 * 1024 * 1024)
    if (decoded.incompleteTail) throw new Error('The log has an incomplete block tail.')
    bytes = decoded.bytes
  } finally { await file.close() }
} else bytes = decodeBytes(await readFile(path))
process.stdout.write(bytes)
