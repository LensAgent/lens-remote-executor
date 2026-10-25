import { open } from 'node:fs/promises'
import { readCompressedLog } from './compressed-log.js'
import { readStoredObject } from './stored-object.js'

const path = process.argv[2]
if (path === undefined || !/\.(?:blob|zlog)$/u.test(path)) {
  throw new Error('Usage: node dist/decode-storage.js <payload.blob|segment.zlog>')
}
let bytes: Buffer
if (path.endsWith('.zlog')) {
  const file = await open(path, 'r')
  try {
    const decoded = await readCompressedLog(file, 256 * 1024 * 1024)
    if (decoded.incompleteTail) throw new Error('The log has an incomplete block tail.')
    bytes = decoded.bytes
  } finally { await file.close() }
} else bytes = await readStoredObject(path)
process.stdout.write(bytes)
