import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, open, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants, zstdCompressSync } from 'node:zlib'
import { AuditLog } from './audit.ts'
import { AuditQueryError, queryAudit } from './audit-query.ts'
import { LOG_MAGIC, MAX_BLOCK_BYTES, readCompressedLog, writeBlocks } from './compressed-log.ts'
import { EvidenceStore } from './evidence.ts'
import { decodeBytes, encodeBytes } from './storage-codec.ts'
import { readStoredObject } from './stored-object.ts'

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

test('failed evidence receipt creation removes the unpublished payload', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-evidence-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const evidence = new EvidenceStore(directory)
  const original = fs.open
  try {
    fs.open = (path, flags, mode) => String(path).endsWith('.receipt.blob')
      ? Promise.reject(new Error('receipt unavailable')) : original(path, flags, mode)
    syncBuiltinESMExports()
    await assert.rejects(evidence.capture(Buffer.from('sample'), { scope: 'returned_text', offset: 0,
      next_offset: 6, source_size_bytes: 6, complete: true }), /receipt unavailable/)
  } finally { fs.open = original; syncBuiltinESMExports() }
  assert.deepEqual(await readdir(directory), [])
})

test('evidence stores hot payload and receipt with original identity, and rejects old stores untouched', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-evidence-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const raw = Buffer.from('Returned content\0'.repeat(1000))
  const receipt = await new EvidenceStore(directory).capture(raw, {
    scope: 'returned_text', offset: 12, next_offset: 12 + raw.length, source_size_bytes: raw.length + 24, complete: false
  })
  assert.equal(receipt.content_sha256, createHash('sha256').update(raw).digest('hex'))
  assert.equal(receipt.returned_bytes, raw.length)
  const payloadPath = join(directory, `${receipt.evidence_id}.blob`)
  const payload = await readFile(payloadPath)
  assert.equal(payload.readUInt32LE(8), 0)
  assert.deepEqual(payload.subarray(16), raw)
  assert.deepEqual(await readStoredObject(payloadPath), raw)
  const storedReceipt: unknown = JSON.parse((await readStoredObject(join(directory, `${receipt.evidence_id}.receipt.blob`))).toString('utf8'))
  assert.deepEqual(storedReceipt, receipt)
  assert.equal((await readdir(directory)).length, 2)
  const legacy = join(directory, 'legacy')
  await mkdir(legacy)
  await writeFile(join(legacy, 'old.bin'), raw)
  await assert.rejects(new EvidenceStore(legacy).capture(raw, receipt), /Unsupported evidence/u)
  assert.deepEqual(await readdir(legacy), ['old.bin'])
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

const scopedEvent = (index: number) => ({ claimed_client_id: 'client', client_reported_context: { project_id: 'project', task_id: 'task' }, index })
const query = (directory: string, limit = 100, cursor = '') => queryAudit(directory, 'client', 'project', 'task', limit, cursor)

test('audit preserves sequence, hash chain and cursor across sealing and reports incomplete logical tails', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const audit = await AuditLog.create(directory)
  await Promise.all(Array.from({ length: 8 }, (_, index) => audit.append(scopedEvent(index))))
  const first = await query(directory, 3)
  assert.equal(first.events_json.length, 3)
  assert.ok(first.next_cursor)
  assert.ok(audit.path.endsWith('.active.zlog'))
  const before = await readFile(audit.path)
  await audit.close()
  assert.ok(!audit.path.endsWith('.active.zlog'))
  const after = await readFile(audit.path)
  assert.deepEqual(after, before)
  const second = await query(directory, 100, first.next_cursor)
  assert.deepEqual(second.events_json.map(line => (JSON.parse(line) as { index: number }).index), [3, 4, 5, 6, 7])
  assert.equal(second.incomplete_tail, false)
  await writeFile(audit.path, after.subarray(0, after.length - 1))
  await assert.rejects(query(directory), (error: unknown) => error instanceof AuditQueryError && error.reason === 'integrity')
  await writeFile(audit.path, after)
  const active = await AuditLog.create(directory)
  const activePath = active.path
  await active.close()
  await unlink(active.path)
  const output = await open(activePath, 'wx')
  await output.writeFile(LOG_MAGIC)
  try { await writeBlocks(output, Buffer.from('{"unfinished":')); await output.writeFile(Buffer.from([1, 2])) }
  finally { await output.close() }
  const tail = await query(directory)
  assert.equal(tail.events_json.length, 8)
  assert.equal(tail.incomplete_tail, true)
  await unlink(activePath)
  const damaged = Buffer.from(after)
  damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 1
  await writeFile(audit.path, damaged)
  await assert.rejects(query(directory), (error: unknown) => error instanceof AuditQueryError && error.reason === 'integrity')
})

test('audit fails closed on fsync failure and never releases subsequent appends', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-failure-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const audit = await AuditLog.create(directory)
  t.mock.method(audit.handle, 'sync', () => Promise.reject(new Error('sync failed')))
  await assert.rejects(audit.append(scopedEvent(1)), /sync failed/u)
  await assert.rejects(audit.append(scopedEvent(2)), /unavailable/u)
  await assert.rejects(audit.close(), /unavailable/u)
})

test('audit follows the same sealed identity when close races with lstat or open', async t => {
  for (const phase of ['before-lstat', 'before-open']) {
    const directory = await mkdtemp(join(tmpdir(), 'lens-audit-race-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const audit = await AuditLog.create(directory)
    await audit.append(scopedEvent(1))
    const activePath = audit.path
    const original = fs.lstat
    const mock = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
      if (args[0] === activePath && phase === 'before-lstat') await audit.close()
      const result = await original(...args)
      if (args[0] === activePath && phase === 'before-open') await audit.close()
      return result
    })
    syncBuiltinESMExports()
    try {
      assert.equal((await query(directory)).events_json.length, 1)
    } finally { mock.mock.restore(); syncBuiltinESMExports() }
  }
})

test('audit bounds individual decoded records and returned events', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-limit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const audit = await AuditLog.create(directory)
  await audit.append({ ...scopedEvent(1), text: 'a'.repeat(MAX_BLOCK_BYTES + 1) })
  await assert.rejects(query(directory), (error: unknown) => error instanceof AuditQueryError && error.reason === 'limit')
  await audit.close()
  await unlink(audit.path)
  const path = join(directory, 'limit.zlog')
  const output = await open(path, 'wx')
  try {
    await output.writeFile(LOG_MAGIC)
    for (let index = 0; index < 9; index += 1) await writeBlocks(output, Buffer.alloc(MAX_BLOCK_BYTES, 97), 1)
  } finally { await output.close() }
  await assert.rejects(query(directory), (error: unknown) => error instanceof AuditQueryError && error.reason === 'limit')
})

test('audit pagination accepts more than 1000 segments without retaining their contents', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-segments-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (let index = 0; index < 1001; index += 1) {
    await writeFile(join(directory, `empty-${String(index).padStart(4, '0')}.zlog`), LOG_MAGIC)
  }
  const audit = await AuditLog.create(directory)
  await audit.append(scopedEvent(1))
  await audit.append(scopedEvent(2))
  await audit.close()
  const first = await query(directory, 1)
  assert.deepEqual(first.events_json.map(line => (JSON.parse(line) as { index: number }).index), [1])
  const second = await query(directory, 1, first.next_cursor)
  assert.deepEqual(second.events_json.map(line => (JSON.parse(line) as { index: number }).index), [2])
  assert.equal(second.next_cursor, '')
})

test('audit streams over 32 MiB of valid history and does not skip a record when its page is full', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-stream-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const audit = await AuditLog.create(directory)
  // A record outside this caller's scope may exceed the return-page budget and span physical blocks.
  await audit.append({ ...scopedEvent(-1), claimed_client_id: 'other', text: '文'.repeat(Math.ceil(MAX_BLOCK_BYTES / 3)) })
  const text = 'a'.repeat(512 * 1024)
  for (let index = 0; index < 64; index += 1) await audit.append({ ...scopedEvent(index), text })
  await audit.append(scopedEvent(64))
  await audit.close()
  const first = await query(directory, 100)
  assert.deepEqual(first.events_json.map(line => (JSON.parse(line) as { index: number }).index), [0])
  const second = await query(directory, 100, first.next_cursor)
  assert.deepEqual(second.events_json.map(line => (JSON.parse(line) as { index: number }).index), [1])
  assert.ok(second.next_cursor)
})

test('audit refuses legacy segments instead of hiding them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-audit-old-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'old.jsonl'), '{}\n')
  await assert.rejects(AuditLog.create(directory), /Unsupported audit/u)
  await assert.rejects(query(directory), (error: unknown) => error instanceof AuditQueryError && error.reason === 'integrity')
  assert.deepEqual(await readdir(directory), ['old.jsonl'])
})
