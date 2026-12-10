import assert from 'node:assert/strict'
import fs, { mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import zlib from 'node:zlib'
import { AuditLog } from './audit.ts'
import { queryAudit } from './audit-query.ts'
import { EvidenceStore } from './evidence.ts'
import { IdleMaintenance, STORAGE_IDLE_MS } from './idle-maintenance.ts'
import { rawObject, readStoredObject } from './stored-object.ts'

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lens-hot-cold-'))
  const clock = { now: 0 }
  const maintenance = new IdleMaintenance({ now: () => clock.now, idleMs: 30 })
  const finalizers: (() => void | Promise<void>)[] = []
  t.after(async () => {
    for (const finalize of finalizers.reverse()) await finalize()
    await maintenance.close()
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, clock, maintenance, onCleanup: (finalize: () => void | Promise<void>) => { finalizers.push(finalize) } }
}

const range = { scope: 'returned_text' as const, offset: 0, next_offset: 4096, source_size_bytes: 4096, complete: true }
const event = (index: number) => ({ claimed_client_id: 'client', client_reported_context: { project_id: 'project', task_id: 'task' }, index, text: 'repeat '.repeat(100) })
const query = (directory: string, maintenance: IdleMaintenance, limit = 100, cursor = '') =>
  queryAudit(directory, 'client', 'project', 'task', limit, cursor, path => maintenance.touch(path))

function pauseCompression(t: TestContext, onCleanup: (finalize: () => void) => void) {
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const original = zlib.zstdCompress
  const mock = t.mock.method(zlib, 'zstdCompress', (...args: Parameters<typeof zlib.zstdCompress>) => {
    started.resolve(undefined)
    void release.promise.then(() => { original(...args) })
  })
  syncBuiltinESMExports()
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports() }
  onCleanup(() => { release.resolve(undefined); restore() })
  return { started: started.promise, release: () => release.resolve(undefined), restore }
}

test('hot writes and close never call compression; evidence cools only after idle and remains readable', async t => {
  const { directory, clock, maintenance } = await fixture(t)
  assert.equal(STORAGE_IDLE_MS, 30 * 60 * 1000)
  const store = new EvidenceStore(join(directory, 'evidence'), maintenance)
  const sync = t.mock.method(zlib, 'zstdCompressSync', () => { throw new Error('Foreground compression') })
  const async = t.mock.method(zlib, 'zstdCompress', () => { throw new Error('Foreground compression') })
  syncBuiltinESMExports()
  const raw = Buffer.alloc(4096, 97)
  let receipt
  try {
    receipt = await store.capture(raw, range)
    const audit = await AuditLog.create(join(directory, 'audit'), maintenance)
    await audit.append(event(1))
    const before = await readFile(audit.path)
    assert.equal(before.readUInt32LE(16), 0)
    await audit.close()
    assert.deepEqual(await readFile(audit.path), before)
  } finally { sync.mock.restore(); async.mock.restore(); syncBuiltinESMExports() }
  const path = join(store.directory, `${receipt.evidence_id}.blob`)
  clock.now = 29
  await maintenance.runDue()
  assert.equal((await readFile(path)).readUInt32LE(8), 0)
  assert.deepEqual((await store.read(receipt.evidence_id)).bytes, raw)
  clock.now = 58
  await maintenance.runDue()
  assert.equal((await readFile(path)).readUInt32LE(8), 0)
  clock.now = 59
  await maintenance.runDue()
  assert.equal((await readFile(path)).readUInt32LE(8), 1)
  assert.equal((await readFile(join(store.directory, `${receipt.evidence_id}.receipt.blob`))).readUInt32LE(8), 1)
  assert.deepEqual(await store.read(receipt.evidence_id), { bytes: raw, receipt })
  await query(join(directory, 'audit'), maintenance)
  clock.now = 89
  const noRecool = t.mock.method(zlib, 'zstdCompress', () => { throw new Error('Already cold data was recompressed') })
  syncBuiltinESMExports()
  try { await maintenance.runDue() }
  finally { noRecool.mock.restore(); syncBuiltinESMExports() }
})

test('restart gives existing hot objects and audit segments a fresh grace period', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const store = new EvidenceStore(join(directory, 'evidence'))
  const receipt = await store.capture(Buffer.alloc(4096, 97), range)
  const prior = await AuditLog.create(join(directory, 'audit'))
  await prior.append(event(1))
  await prior.close()
  const objectPath = join(store.directory, `${receipt.evidence_id}.blob`)
  clock.now = 10_000
  await new EvidenceStore(store.directory, maintenance).initialize()
  const current = await AuditLog.create(join(directory, 'audit'), maintenance)
  onCleanup(() => current.close())
  clock.now = 10_029
  await maintenance.runDue()
  assert.equal((await readFile(objectPath)).readUInt32LE(8), 0)
  assert.equal((await readFile(prior.path)).readUInt32LE(16), 0)
  clock.now = 10_030
  await maintenance.runDue()
  assert.equal((await readFile(objectPath)).readUInt32LE(8), 1)
  assert.equal((await readFile(prior.path)).readUInt32LE(16), 1)
})

test('shared audit directories never cool another live owner or an unowned active segment', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const other = await AuditLog.create(directory)
  onCleanup(() => other.close())
  await other.append(event(1))
  const hot = await readFile(other.path)
  const unowned = join(directory, 'unknown.active.zlog')
  await writeFile(unowned, hot)
  const current = await AuditLog.create(directory, maintenance)
  onCleanup(() => current.close())
  clock.now = 30
  await maintenance.runDue()
  assert.deepEqual(await readFile(other.path), hot)
  assert.deepEqual(await readFile(unowned), hot)
  await other.append(event(2))
  assert.equal((await readFile(other.path)).readUInt32LE(16), 0)
})

test('activity during native compression cancels audit publication and later appends survive cooling', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const audit = await AuditLog.create(directory, maintenance)
  onCleanup(() => audit.close())
  await audit.append(event(1))
  clock.now = 30
  const paused = pauseCompression(t, onCleanup)
  const cooling = maintenance.runDue()
  await paused.started
  await audit.append(event(2))
  paused.release()
  await cooling
  paused.restore()
  assert.equal((await readFile(audit.path)).readUInt32LE(16), 0)
  const first = await query(directory, maintenance, 1)
  clock.now = 60
  await maintenance.runDue()
  assert.equal((await readFile(audit.path)).readUInt32LE(16), 1)
  await audit.append(event(3))
  const remaining = await query(directory, maintenance, 100, first.next_cursor)
  assert.deepEqual(remaining.events_json.map(line => (JSON.parse(line) as { index: number }).index), [2, 3])
})

test('audit query activity cancels an in-flight cooling publication', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const audit = await AuditLog.create(directory, maintenance)
  onCleanup(() => audit.close())
  await audit.append(event(1))
  clock.now = 30
  const paused = pauseCompression(t, onCleanup)
  const cooling = maintenance.runDue()
  await paused.started
  assert.equal((await query(directory, maintenance)).events_json.length, 1)
  paused.release()
  await cooling
  assert.equal((await readFile(audit.path)).readUInt32LE(16), 0)
})

test('cooling cannot replace a changed object or recreate deleted evidence', async t => {
  for (const action of ['replace', 'delete']) {
    const { directory, clock, maintenance, onCleanup } = await fixture(t)
    const store = new EvidenceStore(directory, maintenance)
    const receipt = await store.capture(Buffer.alloc(4096, 97), range)
    const path = join(directory, `${receipt.evidence_id}.blob`)
    const receiptPath = join(directory, `${receipt.evidence_id}.receipt.blob`)
    clock.now = 30
    const paused = pauseCompression(t, onCleanup)
    const cooling = maintenance.runDue()
    await paused.started
    if (action === 'replace') await writeFile(path, rawObject(Buffer.alloc(4096, 98)))
    else { await unlink(path); await unlink(receiptPath) }
    paused.release()
    await cooling
    paused.restore()
    if (action === 'replace') assert.deepEqual(await readStoredObject(path), Buffer.alloc(4096, 98))
    else assert.deepEqual(await readdir(directory), [])
    assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false)
  }
})

test('process-owned timer uses one compression queue and close cancels pending publication', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const store = new EvidenceStore(directory, maintenance)
  const receipt = await store.capture(Buffer.alloc(4096, 97), range)
  clock.now = 30
  const paused = pauseCompression(t, onCleanup)
  maintenance.start(error => { throw error }, 5)
  await paused.started
  const closing = maintenance.close()
  paused.release()
  await closing
  assert.equal((await readFile(join(directory, `${receipt.evidence_id}.blob`))).readUInt32LE(8), 0)
  assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false)
})

test('maintenance bounds concurrency and coalesces overlapping ticks', async t => {
  const { clock, maintenance } = await fixture(t)
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  let count = 0
  let active = 0
  let maximum = 0
  for (const key of ['first', 'second']) maintenance.track(key, async current => {
    count += 1
    active += 1
    maximum = Math.max(maximum, active)
    started.resolve(undefined)
    await release.promise
    active -= 1
    return current()
  })
  clock.now = 30
  const first = maintenance.runDue()
  const second = maintenance.runDue()
  assert.equal(first, second)
  await started.promise
  assert.equal(active, 1)
  release.resolve(undefined)
  await first
  await maintenance.runDue()
  assert.equal(maximum, 1)
  assert.equal(count, 2)
  assert.equal(maintenance.pendingCount, 0)
})

test('completed evidence and audit work leaves the queue and later audit writes re-enqueue it', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const store = new EvidenceStore(join(directory, 'evidence'), maintenance)
  const receipt = await store.capture(Buffer.alloc(4096, 97), range)
  const audit = await AuditLog.create(join(directory, 'audit'), maintenance)
  onCleanup(() => audit.close())
  await audit.append(event(1))
  assert.equal(maintenance.pendingCount, 3)
  clock.now = 30
  await maintenance.runDue()
  assert.equal(maintenance.pendingCount, 0)
  await store.read(receipt.evidence_id)
  await query(join(directory, 'audit'), maintenance)
  assert.equal(maintenance.pendingCount, 0)
  await audit.append(event(2))
  assert.equal(maintenance.pendingCount, 1)
  clock.now = 60
  await maintenance.runDue()
  assert.equal(maintenance.pendingCount, 0)
  assert.equal((await query(join(directory, 'audit'), maintenance)).events_json.length, 2)
  await new EvidenceStore(store.directory, maintenance).initialize()
  assert.equal(maintenance.pendingCount, 0)
  clock.now = 90
  await maintenance.runDue()
  assert.equal(maintenance.pendingCount, 0, 'already cold objects are retired after restart too')
})

test('a damaged file cannot starve other maintenance candidates', async t => {
  const { clock, maintenance } = await fixture(t)
  let completed = 0
  maintenance.track('damaged', () => Promise.reject(new Error('Invalid storage object')))
  maintenance.track('healthy', () => { completed += 1; return Promise.resolve(true) })
  clock.now = 30
  await assert.rejects(maintenance.runDue(), (error: unknown) => error instanceof AggregateError && error.errors.length === 1)
  assert.equal(completed, 1)
  await assert.rejects(maintenance.runDue(), AggregateError)
  assert.equal(completed, 1)
})

test('audit publication rechecks source identity after closing the writer handle', async t => {
  const { directory, clock, maintenance, onCleanup } = await fixture(t)
  const audit = await AuditLog.create(directory, maintenance)
  onCleanup(() => audit.close())
  await audit.append(event(1))
  const hot = await readFile(audit.path)
  const handle = audit.handle
  const originalClose = handle.close.bind(handle)
  const mock = t.mock.method(handle, 'close', async () => {
    await originalClose()
    await rename(audit.path, join(directory, 'previous.tmp'))
    await writeFile(audit.path, hot)
  })
  clock.now = 30
  try { await maintenance.runDue() }
  finally { mock.mock.restore() }
  assert.deepEqual(await readFile(audit.path), hot)
  await audit.append(event(2))
  assert.equal((await query(directory, maintenance)).events_json.length, 2)
})

test('one object handle keeps header and payload together across path replacement', async t => {
  const { directory } = await fixture(t)
  const path = join(directory, 'object.blob')
  await writeFile(path, rawObject(Buffer.from('before')))
  const original = fs.open
  const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await original(...args)
    if (args[0] === path) {
      try {
        // Windows rejects replacing an open destination, but permits renaming its source handle.
        await rename(path, join(directory, 'previous.blob'))
        await writeFile(path, rawObject(Buffer.from('after replacement')))
      } catch (error) { await file.close(); throw error }
    }
    return file
  })
  syncBuiltinESMExports()
  try { assert.deepEqual(await readStoredObject(path), Buffer.from('before')) }
  finally { mock.mock.restore(); syncBuiltinESMExports() }
  assert.deepEqual(await readStoredObject(path), Buffer.from('after replacement'))
})

test('object readers reject invalid encoding, original length, old format and truncated cold frames', async t => {
  const { directory, clock, maintenance } = await fixture(t)
  const store = new EvidenceStore(directory, maintenance)
  const receipt = await store.capture(Buffer.alloc(4096, 97), range)
  const path = join(directory, `${receipt.evidence_id}.blob`)
  const hot = await readFile(path)
  const badEncoding = Buffer.from(hot)
  badEncoding.writeUInt32LE(2, 8)
  await writeFile(path, badEncoding)
  await assert.rejects(readStoredObject(path), /header/u)
  const badLength = Buffer.from(hot)
  badLength.writeUInt32LE(4095, 12)
  await writeFile(path, badLength)
  await assert.rejects(readStoredObject(path), /length/u)
  await writeFile(path, Buffer.from('old uncompressed payload'))
  await assert.rejects(readStoredObject(path), /format/u)
  await writeFile(path, hot)
  clock.now = 30
  await maintenance.runDue()
  const cold = await readFile(path)
  await writeFile(path, cold.subarray(0, cold.length - 1))
  await assert.rejects(readStoredObject(path), /truncated/u)
})
