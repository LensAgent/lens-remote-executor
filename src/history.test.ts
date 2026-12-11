import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { FileHistory } from './history.ts'
import { WorkspaceFiles } from './filesystem.ts'
import { RequestError } from './request-error.ts'
import { IdleMaintenance } from './idle-maintenance.ts'
import { encodeBytes } from './storage-codec.ts'

async function setup(t: TestContext, maintenance?: IdleMaintenance) {
  const directory = await mkdtemp(join(tmpdir(), 'lens-history-'))
  t.after(async () => { await maintenance?.close(); await rm(directory, { recursive: true, force: true }) })
  const root = join(directory, 'files')
  await mkdir(root)
  const history = new FileHistory(join(directory, 'state'), maintenance)
  const path = join(root, 'target.txt')
  const gitDir = join(history.stateRoot, 'workspaces', 'workspace', 'history.git')
  const git = (args: string[], input?: Buffer) => execFileSync('git', ['--git-dir', gitDir, ...args], { input, windowsHide: true })
  const prepare = (callId: string, before: Buffer | null, after: Buffer | null) => history.prepare('workspace', callId, [{ absolutePath: path, rootPath: root, before, after }], { digest: callId, reply: { ok: true } })
  const validate = (target: string) => { assert.equal(target, path); return Promise.resolve(target) }
  return { history, root, path, gitDir, git, prepare, validate }
}

test('history preview and revert validate prepared paths before reading current bytes', async t => {
  const { history, path, prepare } = await setup(t)
  await prepare('pending', Buffer.from('before'), Buffer.from('after'))
  await writeFile(path, 'after')
  const originalRead = fs.readFile
  let unauthorizedReads = 0
  const read = t.mock.method(fs, 'readFile', (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === path) { unauthorizedReads += 1; throw new Error('unvalidated path was read') }
    return originalRead(...args)
  })
  syncBuiltinESMExports()
  try {
    const rejectPath = () => Promise.reject(new Error('outside workspace'))
    const preview = await history.describe('workspace', ['pending'], rejectPath)
    assert.ok(preview.conflicts.some(conflict => conflict.reason === 'outside_workspace'))
    const revert = await history.revert('workspace', ['pending'], 'revert', true, rejectPath)
    assert.ok(revert.conflicts.some(conflict => conflict.reason === 'outside_workspace'))
    await assert.rejects(history.replay('workspace', 'pending', 'pending', rejectPath), /outside workspace/u)
    assert.equal(unauthorizedReads, 0)
  } finally {
    read.mock.restore(); syncBuiltinESMExports()
  }
})

test('history rejects a recorded file replaced by an outside symlink', async t => {
  const { history, root, path, prepare } = await setup(t)
  const outside = join(dirname(root), 'outside.txt')
  await writeFile(path, 'after')
  await writeFile(outside, 'after')
  const record = await prepare('committed', Buffer.from('before'), Buffer.from('after'))
  await history.markCommitted(record)
  await prepare('pending-link', Buffer.from('before'), Buffer.from('after'))
  await unlink(path)
  try { await symlink(outside, path, 'file') }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('File symlink creation is unavailable.'); return }
    throw error
  }
  const files = new WorkspaceFiles(dirname(root))
  const validate = (target: string) => files.canonical([root], target, false)
  const preview = await history.describe('workspace', ['committed'], validate)
  assert.equal(preview.revertable, false)
  assert.ok(preview.conflicts.some(conflict => conflict.reason === 'outside_workspace'))
  const reverted = await history.revert('workspace', ['committed'], 'revert', true, validate)
  assert.ok(reverted.conflicts.some(conflict => conflict.reason === 'outside_workspace'))
  assert.equal(await readFile(outside, 'utf8'), 'after')
  await unlink(path)
  const inside = join(root, 'other.txt')
  await writeFile(inside, 'after')
  await symlink(inside, path, 'file')
  const insidePreview = await history.describe('workspace', ['committed'], validate)
  assert.equal(insidePreview.revertable, false)
  assert.ok(insidePreview.conflicts.some(conflict => conflict.reason === 'path_changed'))
  const insideRevert = await history.revert('workspace', ['committed'], 'inside-revert', true, validate)
  assert.ok(insideRevert.conflicts.some(conflict => conflict.reason === 'path_changed'))
  await assert.rejects(history.replay('workspace', 'pending-link', 'pending-link', validate), /different path/u)
  assert.equal(await readFile(inside, 'utf8'), 'after')
})

test('history previews only simulated paths and distinguishes absent and empty files', async t => {
  const { history, path, git, prepare, validate } = await setup(t)
  await writeFile(path, 'current')
  const record = await prepare('edit', Buffer.alloc(0), Buffer.from('current'))
  await history.markCommitted(record)
  const listing = await history.describe('workspace', ['edit'], validate)
  assert.equal(listing.preview, undefined)
  const preview = (await history.describe('workspace', ['edit'], validate, path)).preview
  assert.equal(preview?.currentText, 'current')
  assert.equal(preview.targetText, '')
  assert.equal(preview.currentExists, true)
  assert.equal(preview.targetExists, true)
  assert.equal(preview.currentHash, git(['hash-object', '--stdin'], Buffer.from('current')).toString().trim())
  assert.equal(preview.targetHash, git(['hash-object', '--stdin'], Buffer.alloc(0)).toString().trim())
  assert.equal(await readFile(path, 'utf8'), 'current')
  await assert.rejects(history.describe('workspace', ['edit'], validate, `${path}.other`), /not part of this revert/u)
  await assert.rejects(history.describe('missing-workspace', ['edit'], validate, path), /not part of this revert/u)
  await assert.rejects(history.describe('workspace', ['edit'], () => Promise.reject(new Error('denied')), path), /not part of this revert/u)
  const created = await prepare('create', null, Buffer.from('current'))
  await history.markCommitted(created)
  const removal = (await history.describe('workspace', ['create'], validate, path)).preview
  assert.equal(removal?.targetExists, false)
  assert.equal(removal.targetHash, '')
  assert.equal(removal.targetText, '')
  await unlink(path)
  const missing = (await history.describe('workspace', ['edit'], validate, path)).preview
  assert.equal(missing?.currentExists, false)
  assert.equal(missing.currentHash, '')
})

test('history previews bound UTF-8 text and withhold binary bodies', async t => {
  const { history, path, prepare, validate } = await setup(t)
  const before = Buffer.from(`${'a'.repeat(131071)}\u4e2dextra`)
  const after = Buffer.from('\u2600'.repeat(50000))
  await writeFile(path, after)
  const record = await prepare('large', before, after)
  await history.markCommitted(record)
  const preview = (await history.describe('workspace', ['large'], validate, path)).preview
  assert.equal(preview?.binary, false)
  assert.equal(preview.truncated, true)
  assert.ok(Buffer.byteLength(preview.currentText) + Buffer.byteLength(preview.targetText) <= 256 * 1024)
  assert.equal(preview.targetText, 'a'.repeat(131071))
  assert.equal(preview.currentText.includes('\ufffd'), false)
  const binary = await prepare('binary', Buffer.from([0xff, 0]), after)
  await history.markCommitted(binary)
  const binaryPreview = (await history.describe('workspace', ['binary'], validate, path)).preview
  assert.equal(binaryPreview?.binary, true)
  assert.equal(binaryPreview.currentText, '')
  assert.equal(binaryPreview.targetText, '')
  assert.ok(binaryPreview.currentHash && binaryPreview.targetHash)
})

test('history stores native Git blobs and resolves prepared writes using original bytes, including deletion', async t => {
  const { history, path, git, prepare } = await setup(t)
  const before = Buffer.from([0, 255, 10, 128, 1])
  const after = Buffer.from('A new body\0'.repeat(200))
  await writeFile(path, before)
  const record = await prepare('write', before, after)
  const file = record.files[0]
  assert.ok(file?.afterOid && file.beforeOid)
  assert.equal(record.version, 3)
  assert.equal(file.afterOid, git(['hash-object', '--stdin'], after).toString().trim())
  const stored = git(['cat-file', 'blob', file.afterOid])
  assert.deepEqual(stored, after)
  assert.deepEqual(git(['show', 'refs/lens/calls/write:0.before']), before)
  assert.deepEqual(await history.readBlob('workspace', file.beforeOid), before)
  const metadata: unknown = JSON.parse(git(['show', 'refs/lens/calls/write:meta.json']).toString('utf8'))
  assert.deepEqual(metadata, record)
  assert.equal((await history.describe('workspace', ['write'], target => Promise.resolve(target))).calls[0]?.status, 'ABORTED')
  assert.equal((await history.read('workspace', 'write'))?.status, 'PREPARED')
  await writeFile(path, after)
  assert.deepEqual(await history.replay('workspace', 'write', 'write', target => Promise.resolve(target)), { ok: true })
  assert.equal((await history.read('workspace', 'write'))?.status, 'COMMITTED')
  await assert.rejects(history.replay('workspace', 'write', 'different', target => Promise.resolve(target)), /different arguments/u)
  const deletion = await prepare('delete-file', after, null)
  await unlink(path)
  assert.equal((await history.resolvePending(deletion, target => Promise.resolve(target))).status, 'COMMITTED')
})

test('revert shares describe simulation, preserves exact bytes and can itself be reverted', async t => {
  const { history, path, prepare, validate } = await setup(t)
  const original = Buffer.from([255, 0, 10, 128])
  const middle = Buffer.from('middle')
  const final = Buffer.from('final')
  await writeFile(path, original)
  const first = await prepare('first', original, middle)
  await writeFile(path, middle)
  await history.markCommitted(first)
  const second = await prepare('second', middle, final)
  await writeFile(path, final)
  await history.markCommitted(second)
  assert.equal((await history.describe('workspace', ['first'], validate)).conflicts[0]?.reason, 'content_changed')
  assert.equal((await history.describe('workspace', ['first', 'second'], validate)).revertable, true)
  const restored = await history.revert('workspace', ['first', 'second'], 'revert', false, validate)
  assert.equal(restored.conflicts.length, 0)
  assert.deepEqual(await readFile(path), original)
  await history.revert('workspace', ['revert'], 'redo', false, validate)
  assert.deepEqual(await readFile(path), final)
  assert.deepEqual(await history.delete('workspace', ['first', 'second', 'missing']), { deleted: 2, missing: 1 })
  assert.equal(await history.read('workspace', 'first'), null)
  assert.equal((await history.read('workspace', 'redo'))?.status, 'COMMITTED')
})

test('unknown writes and force cannot bypass workspace validation', async t => {
  const { history, path, prepare, validate } = await setup(t)
  const before = Buffer.from('before')
  await writeFile(path, before)
  const record = await prepare('unknown', before, Buffer.from('after'))
  await writeFile(path, Buffer.from('external edit'))
  assert.equal((await history.resolvePending(record, target => Promise.resolve(target))).status, 'UNKNOWN')
  assert.equal((await history.describe('workspace', ['unknown'], validate)).conflicts[0]?.reason, 'unresolved')
  const denied = await history.revert('workspace', ['unknown'], 'denied', true, () => Promise.reject(new Error('outside')))
  assert.equal(denied.conflicts[0]?.reason, 'outside_workspace')
  assert.equal(await readFile(path, 'utf8'), 'external edit')
  await history.revert('workspace', ['unknown'], 'forced', true, validate)
  assert.deepEqual(await readFile(path), before)
})

test('empty content stays distinct from an absent file through pending recovery and revert', async t => {
  const { history, path, prepare, validate } = await setup(t)
  await prepare('create-empty', null, Buffer.alloc(0))
  assert.equal((await history.describe('workspace', ['create-empty'], validate)).calls[0]?.status, 'ABORTED')
  await writeFile(path, Buffer.alloc(0))
  assert.deepEqual(await history.replay('workspace', 'create-empty', 'create-empty', target => Promise.resolve(target)), { ok: true })
  await history.revert('workspace', ['create-empty'], 'remove-empty', false, validate)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await history.revert('workspace', ['remove-empty'], 'restore-empty', false, validate)
  assert.deepEqual(await readFile(path), Buffer.alloc(0))
})

test('history rejects legacy storage and unsupported record versions without rewriting them', async t => {
  const { history, gitDir, git, prepare } = await setup(t)
  const record = await prepare('first', null, Buffer.from('data'))
  const legacy = Buffer.from(JSON.stringify({ ...record, version: 1 }))
  const metaOid = git(['hash-object', '-w', '--stdin'], legacy).toString().trim()
  const tree = git(['mktree'], Buffer.from(`100644 blob ${metaOid}\tmeta.json\n`)).toString().trim()
  const commit = git(['-c', 'user.name=Storage Test', '-c', 'user.email=test@localhost', 'commit-tree', tree, '-m', 'legacy']).toString().trim()
  git(['update-ref', 'refs/lens/calls/first', commit])
  await assert.rejects(history.read('workspace', 'first'), /Unsupported file history record/u)
  git(['config', '--unset', 'lens.storageVersion'])
  const reopened = new FileHistory(history.stateRoot)
  await assert.rejects(reopened.read('workspace', 'first'), /Unsupported file history storage/u)
  assert.equal(execFileSync('git', ['--git-dir', gitDir, 'rev-parse', 'refs/lens/calls/first']).toString().trim(), commit)
})

test('native history rejects zstd version 2 before reading or mutating its records', async t => {
  const { history, gitDir, git, prepare, path, root, validate } = await setup(t)
  const raw = Buffer.from('previous zstd history')
  const record = await prepare('stored', null, raw)
  const compressedOid = git(['hash-object', '-w', '--stdin'], encodeBytes(raw)).toString().trim()
  const metadata = encodeBytes(Buffer.from(JSON.stringify({ ...record, version: 2, files: [{ ...record.files[0],
    afterOid: compressedOid, beforeSha256: null, beforeSize: null,
    afterSha256: createHash('sha256').update(raw).digest('hex'), afterSize: raw.length
  }] })))
  const metaOid = git(['hash-object', '-w', '--stdin'], metadata).toString().trim()
  const tree = git(['mktree'], Buffer.from(`100644 blob ${compressedOid}\t0.after.zst\n100644 blob ${metaOid}\tmeta.json.zst\n`)).toString().trim()
  const commit = git(['-c', 'user.name=Storage Test', '-c', 'user.email=test@localhost', 'commit-tree', tree, '-m', 'zstd history']).toString().trim()
  git(['update-ref', 'refs/lens/calls/stored', commit])
  git(['config', 'lens.storageVersion', '2'])
  const previousConfig = await readFile(join(gitDir, 'config'))
  const previousSequence = await readFile(join(gitDir, '..', 'sequence'))
  const reopened = new FileHistory(history.stateRoot)
  const rejectFormat = /Unsupported file history storage format/u
  await assert.rejects(reopened.read('workspace', 'stored'), rejectFormat)
  await assert.rejects(reopened.readBlob('workspace', compressedOid), rejectFormat)
  await assert.rejects(reopened.replay('workspace', 'stored', 'stored', target => Promise.resolve(target)), rejectFormat)
  await assert.rejects(reopened.describe('workspace', ['stored'], validate), rejectFormat)
  await assert.rejects(reopened.revert('workspace', ['stored'], 'revert', true, validate), rejectFormat)
  await assert.rejects(reopened.prepare('workspace', 'new', [{ absolutePath: path, rootPath: root, before: null, after: raw }]), rejectFormat)
  await assert.rejects(reopened.delete('workspace', ['stored']), rejectFormat)
  assert.deepEqual(await readFile(join(gitDir, 'config')), previousConfig)
  assert.deepEqual(await readFile(join(gitDir, '..', 'sequence')), previousSequence)
  assert.equal(git(['rev-parse', 'refs/lens/calls/stored']).toString().trim(), commit)
  assert.deepEqual(git(['cat-file', 'blob', metaOid]), metadata)
  // Even a wrongly changed marker must not turn a zstd tree into "missing history".
  git(['config', 'lens.storageVersion', '3'])
  await assert.rejects(new FileHistory(history.stateRoot).read('workspace', 'stored'), /unsupported or damaged layout/u)
})

test('Git GC prunes deleted call blobs while keeping retained native history readable', async t => {
  let clock = 0
  const maintenance = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  const { history, git, prepare } = await setup(t, maintenance)
  const removed = await prepare('removed', null, Buffer.from('unreferenced snapshot'))
  const retained = await prepare('retained', null, Buffer.from('retained snapshot'))
  await history.markCommitted(removed)
  await history.markCommitted(retained)
  const removedOid = removed.files[0]?.afterOid
  const retainedOid = retained.files[0]?.afterOid
  assert.ok(removedOid && retainedOid)
  assert.deepEqual(await history.delete('workspace', ['removed']), { deleted: 1, missing: 0 })
  assert.equal(await history.read('workspace', 'removed'), null)
  assert.deepEqual(await history.readBlob('workspace', removedOid), Buffer.from('unreferenced snapshot'))
  clock = 29
  await maintenance.runDue()
  assert.deepEqual(git(['cat-file', 'blob', removedOid]), Buffer.from('unreferenced snapshot'))
  clock = 30
  await maintenance.runDue()
  assert.throws(() => git(['cat-file', '-e', removedOid]), /Command failed/u)
  assert.deepEqual(await history.readBlob('workspace', retainedOid), Buffer.from('retained snapshot'))
  assert.equal(git(['for-each-ref', '--format=%(refname)', 'refs/lens/staging/']).toString(), '')
})

test('history reads metadata from one immutable commit when a call ref changes concurrently', async t => {
  const { history, git, prepare } = await setup(t)
  const expected = await prepare('original', null, Buffer.from('original snapshot'))
  await prepare('replacement', null, Buffer.from('replacement snapshot'))
  const replacement = git(['rev-parse', 'refs/lens/calls/replacement']).toString().trim()
  const originalSpawn = childProcess.spawn
  let moved = false
  const mock = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
    if (!moved && args[1].includes('cat-file')) {
      moved = true
      git(['update-ref', 'refs/lens/calls/original', replacement])
    }
    return originalSpawn(...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await history.read('workspace', 'original'), expected)
    assert.equal(moved, true)
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

for (const failure of ['first-write', 'second-write', 'observe', 'persist', 'after-write'] as const) {
  test(`failed revert records the observed outcome and preserves its write error (${failure})`, async t => {
    const { history, root, path } = await setup(t)
    const second = join(root, 'second.txt')
    const paths = failure === 'after-write' ? [path] : [path, second]
    const before = Buffer.from('original')
    const after = Buffer.from('changed')
    const record = await history.prepare('workspace', 'change', paths.map(absolutePath => ({ absolutePath, rootPath: root, before, after })))
    for (const target of paths) await writeFile(target, after)
    await history.markCommitted(record)
    const writeFailure = new Error('injected file write failure')
    const originalRename = fs.rename
    const originalRead = fs.readFile
    const originalSpawn = childProcess.spawn
    let failed = false
    const rename = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
      if (args[1] === (failure === 'first-write' || failure === 'after-write' ? path : second)) {
        if (failure === 'after-write') await originalRename(...args)
        failed = true
        throw writeFailure
      }
      return originalRename(...args)
    })
    const read = t.mock.method(fs, 'readFile', (...args: Parameters<typeof fs.readFile>) => {
      if (failure === 'observe' && failed && args[0] === path) throw new Error('injected observation failure')
      return originalRead(...args)
    })
    const spawn = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
      if (failure === 'persist' && failed && args[1].includes('fast-import')) throw new Error('injected state failure')
      return originalSpawn(...args)
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(history.revert('workspace', ['change'], 'revert', false, target => Promise.resolve(target)), error => error === writeFailure)
    } finally {
      rename.mock.restore(); read.mock.restore(); spawn.mock.restore(); syncBuiltinESMExports()
    }
    const stored = await history.read('workspace', 'revert')
    assert.equal(stored?.status, failure === 'first-write' ? 'ABORTED' : failure === 'after-write' ? 'COMMITTED' : failure === 'second-write' ? 'UNKNOWN' : 'PREPARED')
    assert.deepEqual(await readFile(path), failure === 'first-write' ? after : before)
    if (failure !== 'after-write') assert.deepEqual(await readFile(second), after)
    if (failure === 'second-write' || failure === 'observe' || failure === 'persist') {
      const described = await history.describe('workspace', ['revert'], target => Promise.resolve(target))
      assert.equal(described.calls[0]?.status, 'UNKNOWN')
      assert.ok(described.conflicts.some(conflict => conflict.reason === 'unresolved'))
      assert.equal(described.revertable, false)
    }
  })
}

test('history initializes an empty sequence and rejects corrupt, exhausted or missing counters over existing history', async t => {
  const { history, gitDir, prepare, path, root } = await setup(t)
  assert.equal(await history.read('workspace', 'absent'), null)
  assert.equal(await history.readBlob('workspace', 'a'.repeat(64)), null)
  const first = await prepare('first', null, Buffer.from('first'))
  assert.equal(first.sequence, 1)
  const counter = join(gitDir, '..', 'sequence')
  const reopened = new FileHistory(history.stateRoot)
  const next = () => reopened.prepare('workspace', 'next', [{ absolutePath: path, rootPath: root, before: null, after: Buffer.from('next') }])
  for (const value of ['', '0\n', '-1\n', 'no-number', '12garbage', '1\n\n', '9007199254740992\n', '9007199254740991\n']) {
    await writeFile(counter, value)
    await assert.rejects(next(), /sequence is (corrupt|exhausted)/u)
    assert.equal(await readFile(counter, 'utf8'), value)
    assert.equal(await history.read('workspace', 'next'), null)
  }
  await unlink(counter)
  await assert.rejects(next(), /sequence is missing/u)
  await assert.rejects(prepare('cached', null, Buffer.from('cached')), /sequence is missing/u)
  await assert.rejects(readFile(counter), { code: 'ENOENT' })
  await writeFile(counter, '1\n')
  assert.equal((await next()).sequence, 2)
})

test('history initializes after restart when repository creation preceded an interrupted first counter write', async t => {
  const { history, gitDir, git, prepare, path, root } = await setup(t)
  const counter = join(gitDir, '..', 'sequence')
  const originalRename = fs.rename
  const failure = new Error('first counter write interrupted')
  const rename = t.mock.method(fs, 'rename', (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === counter) throw failure
    return originalRename(...args)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(prepare('interrupted', null, Buffer.from('first')), error => error === failure) }
  finally { rename.mock.restore(); syncBuiltinESMExports() }
  assert.equal(git(['config', '--get', 'lens.storageVersion']).toString().trim(), '3')
  assert.equal(git(['for-each-ref', '--format=%(refname)', 'refs/lens/']).toString(), '')
  await assert.rejects(readFile(counter), { code: 'ENOENT' })
  const reopened = new FileHistory(history.stateRoot)
  const next = () => reopened.prepare('workspace', 'first', [{ absolutePath: path, rootPath: root, before: null, after: Buffer.from('first') }])
  await writeFile(counter, 'broken')
  await assert.rejects(next(), /sequence is corrupt/u)
  assert.equal(await readFile(counter, 'utf8'), 'broken')
  await unlink(counter)
  assert.equal((await next()).sequence, 1)
  assert.equal(await readFile(counter, 'utf8'), '1\n')
})

test('missing sequence cannot be initialized over staging history after restart', async t => {
  const { history, gitDir, git, prepare, path, root } = await setup(t)
  await prepare('first', null, Buffer.from('first'))
  const commit = git(['rev-parse', 'refs/lens/calls/first']).toString().trim()
  git(['update-ref', 'refs/lens/staging/first', commit])
  git(['update-ref', '-d', 'refs/lens/calls/first'])
  const counter = join(gitDir, '..', 'sequence')
  await unlink(counter)
  const reopened = new FileHistory(history.stateRoot)
  await assert.rejects(reopened.prepare('workspace', 'next', [{ absolutePath: path, rootPath: root, before: null, after: Buffer.from('next') }]), /sequence is missing/u)
  await assert.rejects(readFile(counter), { code: 'ENOENT' })
  assert.equal(git(['rev-parse', 'refs/lens/staging/first']).toString().trim(), commit)
  assert.equal(git(['for-each-ref', '--format=%(refname)', 'refs/lens/calls/']).toString(), '')
})

test('history sequence read errors are propagated without replacing the counter', async t => {
  const { history, gitDir, prepare } = await setup(t)
  await prepare('first', null, Buffer.from('first'))
  const counter = join(gitDir, '..', 'sequence')
  const originalRead = fs.readFile
  const failure = Object.assign(new Error('injected counter read failure'), { code: 'EACCES' })
  const read = t.mock.method(fs, 'readFile', (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === counter) throw failure
    return originalRead(...args)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(prepare('second', null, Buffer.from('second')), error => error === failure) }
  finally { read.mock.restore(); syncBuiltinESMExports() }
  assert.equal(await readFile(counter, 'utf8'), '1\n')
  assert.equal(await history.read('workspace', 'second'), null)
})

test('Windows workspace aliases and device names are refused before paths, locks or actions are used', { skip: process.platform !== 'win32' }, async t => {
  const { history, prepare } = await setup(t)
  await prepare('first', null, Buffer.from('content'))
  let invoked = false
  for (const workspaceId of ['Workspace', 'WORKSPACE', 'workspace.', 'con', 'nul', 'prn.txt', 'aux.data', 'com1', 'com9.log', 'lpt1', 'lpt9.txt']) {
    const invalid = (error: unknown) => error instanceof RequestError && error.kind === 'invalid_argument'
    await assert.rejects(history.prepare(workspaceId, 'call', []), invalid)
    await assert.rejects(history.read(workspaceId, 'first'), invalid)
    await assert.rejects(history.delete(workspaceId, ['first']), invalid)
    await assert.rejects(history.once(workspaceId, 'call', 'digest', () => { invoked = true; return Promise.resolve() }), invalid)
  }
  assert.equal(invoked, false)
  assert.equal((await history.read('workspace', 'first'))?.sequence, 1)
})

test('workspace ID validation preserves case-sensitive names outside Windows', { skip: process.platform !== 'linux' }, async t => {
  const { history } = await setup(t)
  assert.equal((await history.prepare('Workspace', 'first', [])).sequence, 1)
  assert.equal((await history.prepare('workspace', 'first', [])).sequence, 1)
  assert.equal((await history.prepare('con', 'first', [])).sequence, 1)
  assert.equal((await history.read('Workspace', 'first'))?.workspaceId, 'Workspace')
  assert.equal((await history.read('workspace', 'first'))?.workspaceId, 'workspace')
})

test('history activity defers queued idle GC and a failed GC never undoes logical deletion', async t => {
  let clock = 0
  const maintenance = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  const { history, prepare, git } = await setup(t, maintenance)
  const removed = await prepare('removed', null, Buffer.from('garbage'))
  await history.markCommitted(removed)
  const originalSpawn = childProcess.spawn
  let attempts = 0
  let failGc = true
  const spawn = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
    if (args[1].includes('gc')) {
      attempts++
      if (failGc) throw new Error('injected GC failure')
    }
    return originalSpawn(...args)
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await history.delete('workspace', ['removed'])).deleted, 1)
    assert.equal(attempts, 0)
    clock = 30
    const collecting = maintenance.runDue()
    const pendingWrite = prepare('new', null, Buffer.from('retained'))
    await collecting
    await pendingWrite
    assert.equal(attempts, 0, 'a queued foreground write invalidates the idle pass')
    clock = 60
    await assert.rejects(maintenance.runDue(), AggregateError)
    assert.equal(attempts, 1)
    assert.equal(await history.read('workspace', 'removed'), null)
    assert.equal((await history.read('workspace', 'new'))?.callId, 'new')
    failGc = false
    clock = 90
    await maintenance.runDue()
    assert.equal(attempts, 2)
    assert.equal(git(['for-each-ref', '--format=%(refname)', 'refs/lens/calls/']).toString().trim(), 'refs/lens/calls/new')
  } finally { spawn.mock.restore(); syncBuiltinESMExports() }
})

test('restart registers existing history for deferred GC and closing cancels a queued pass', async t => {
  const { history, prepare, git } = await setup(t)
  const removed = await prepare('removed', null, Buffer.from('garbage after restart'))
  await history.markCommitted(removed)
  await history.delete('workspace', ['removed'])
  const oid = removed.files[0]?.afterOid
  assert.ok(oid)
  let clock = 0
  const maintenance = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  t.after(() => maintenance.close())
  await new FileHistory(history.stateRoot, maintenance).initialize()
  clock = 29
  await maintenance.runDue()
  assert.deepEqual(git(['cat-file', 'blob', oid]), Buffer.from('garbage after restart'))
  clock = 30
  await maintenance.runDue()
  assert.throws(() => git(['cat-file', '-e', oid]), /Command failed/u)

  const closing = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  await new FileHistory(history.stateRoot, closing).initialize()
  clock = 60
  const originalSpawn = childProcess.spawn
  let collected = false
  const spawn = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
    if (args[1].includes('gc')) collected = true
    return originalSpawn(...args)
  })
  syncBuiltinESMExports()
  try {
    const queued = closing.runDue()
    await closing.close()
    await queued
    assert.equal(collected, false)
  } finally { spawn.mock.restore(); syncBuiltinESMExports(); await closing.close() }
})

test('started history GC keeps the Workspace mutex and close waits for its process', async t => {
  let clock = 0
  const maintenance = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  const { history, prepare, root } = await setup(t, maintenance)
  await prepare('first', null, Buffer.from('retained'))
  const gate = join(root, 'release-gc')
  const started = Promise.withResolvers<undefined>()
  const originalSpawn = childProcess.spawn
  let held = false
  let wroteDuringGc = false
  const spawn = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof childProcess.spawn>) => {
    if (args[1].includes('gc')) {
      held = true
      started.resolve(undefined)
      const script = `const fs=require('node:fs');const cp=require('node:child_process');const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(gate)}))return;clearInterval(timer);const r=cp.spawnSync('git',${JSON.stringify(args[1])},{windowsHide:true});if(r.stdout)process.stdout.write(r.stdout);if(r.stderr)process.stderr.write(r.stderr);process.exitCode=r.status??1},5);setTimeout(()=>{clearInterval(timer);process.exitCode=2},10000).unref()`
      const child = originalSpawn(process.execPath, ['-e', script], args[2])
      child.once('close', () => { held = false })
      return child
    }
    if (held && args[1].includes('fast-import')) wroteDuringGc = true
    return originalSpawn(...args)
  })
  syncBuiltinESMExports()
  clock = 30
  const collecting = maintenance.runDue()
  let pendingWrite: Promise<unknown> | undefined
  try {
    await started.promise
    let wrote = false
    pendingWrite = prepare('after-gc', null, Buffer.from('new data')).then(() => { wrote = true })
    let closed = false
    const closing = maintenance.close().then(() => { closed = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(wrote, false)
    assert.equal(closed, false)
    await writeFile(gate, '')
    await Promise.all([collecting, pendingWrite, closing])
    assert.equal(wroteDuringGc, false)
    assert.equal((await history.read('workspace', 'after-gc'))?.sequence, 2)
  } finally {
    await writeFile(gate, '')
    await Promise.allSettled([collecting, ...(pendingWrite === undefined ? [] : [pendingWrite])])
    spawn.mock.restore(); syncBuiltinESMExports()
  }
})

test('idle GC never recreates a history repository removed after its existence check', async t => {
  let clock = 0
  const maintenance = new IdleMaintenance({ now: () => clock, idleMs: 30 })
  const { prepare, gitDir } = await setup(t, maintenance)
  await prepare('first', null, Buffer.from('stored'))
  const originalAccess = fs.access
  let removed = false
  const access = t.mock.method(fs, 'access', async (...args: Parameters<typeof fs.access>) => {
    await originalAccess(...args)
    if (!removed && args[0] === gitDir) {
      removed = true
      await rm(gitDir, { recursive: true })
    }
  })
  syncBuiltinESMExports()
  try {
    clock = 30
    await assert.rejects(maintenance.runDue(), AggregateError)
    assert.equal(removed, true)
    await assert.rejects(originalAccess(gitDir), { code: 'ENOENT' })
  } finally { access.mock.restore(); syncBuiltinESMExports() }
})
