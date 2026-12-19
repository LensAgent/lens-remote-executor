import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants, zstdCompressSync } from 'node:zlib'
import { LOG_MAGIC, MAX_BLOCK_BYTES, readCompressedLog, writeBlocks } from './compressed-log.ts'
import { decodeBytes, encodeBytes } from './storage-codec.ts'

test('zstd payloads preserve binary bytes and reject legacy, unchecked, corrupt and oversized frames', () => {
  const raw = Buffer.from([0, 255, 254, 128, 10, 0, 99])
  const compressed = encodeBytes(raw)
  assert.deepEqual(decodeBytes(compressed), raw)
  assert.deepEqual(decodeBytes(encodeBytes(Buffer.alloc(0))), Buffer.alloc(0))
  assert.throws(() => decodeBytes(raw), /Unsupported storage format/u)
  assert.throws(() => decodeBytes(zstdCompressSync(raw, { params: { [constants.ZSTD_c_checksumFlag]: 0 } })))
  assert.throws(() => decodeBytes(compressed, raw.length - 1))
  for (let missing = 1; missing <= 4; missing += 1) {
    assert.throws(() => decodeBytes(compressed.subarray(0, compressed.length - missing)), /truncated/u)
  }
  assert.throws(() => decodeBytes(Buffer.concat([compressed, encodeBytes(raw)])), /trailing/u)
  compressed[compressed.length - 1] = (compressed[compressed.length - 1] ?? 0) ^ 1
  assert.throws(() => decodeBytes(compressed))
})

test('block framing round trips a record spanning blocks and distinguishes truncation from corruption', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-zlog-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'stream.zlog')
  const raw = Buffer.from(`{"value":"${'文'.repeat(Math.ceil(MAX_BLOCK_BYTES / 3))}"}\n`)
  const file = await open(path, 'wx+')
  try {
    await file.writeFile(LOG_MAGIC)
    await writeBlocks(file, raw, 1)
    const decoded = await readCompressedLog(file, raw.length)
    assert.deepEqual(decoded, { bytes: raw, incompleteTail: false })
    await assert.rejects(readCompressedLog(file, raw.length - 1), /limit/u)
  } finally { await file.close() }
  const complete = await readFile(path)
  const check = async (bytes: Buffer) => {
    await writeFile(path, bytes)
    const input = await open(path, 'r')
    try { return await readCompressedLog(input, raw.length) }
    finally { await input.close() }
  }
  assert.equal((await check(complete.subarray(0, complete.length - 1))).incompleteTail, true)
  const corrupt = Buffer.from(complete)
  corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 1
  await assert.rejects(check(corrupt), /integrity/u)
  const wrongLength = Buffer.from(complete)
  wrongLength.writeUInt32LE(MAX_BLOCK_BYTES - 1, 12)
  await assert.rejects(check(wrongLength), /integrity/u)
  // A short frame whose outer length was also adjusted is corruption, not an interrupted append.
  const firstLength = complete.readUInt32LE(8)
  const truncatedFrame = Buffer.from(complete.subarray(0, 20 + firstLength - 1))
  truncatedFrame.writeUInt32LE(firstLength - 1, 8)
  await assert.rejects(check(truncatedFrame), /integrity/u)
  await assert.rejects(check(Buffer.from('old jsonl\n')), /integrity/u)
})
