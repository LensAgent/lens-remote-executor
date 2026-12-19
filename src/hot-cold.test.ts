import assert from 'node:assert/strict'
import fs, { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { IdleMaintenance } from './idle-maintenance.ts'
import { coolStoredObject, rawObject, readStoredObject } from './stored-object.ts'

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lens-hot-cold-'))
  const clock = { now: 0 }
  const maintenance = new IdleMaintenance({ now: () => clock.now, idleMs: 30 })
  t.after(async () => {
    await maintenance.close()
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, clock, maintenance }
}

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
  const path = join(directory, 'object.blob')
  await writeFile(path, rawObject(Buffer.alloc(4096, 97)))
  maintenance.track(path, current => coolStoredObject(path, current))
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
