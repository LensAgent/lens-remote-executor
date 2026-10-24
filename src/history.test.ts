import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { FileHistory } from './history.ts'
import { decodeBytes, decodeJson, encodeJson } from './storage-codec.ts'

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lens-history-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'files')
  await mkdir(root)
  const history = new FileHistory(join(directory, 'state'))
  const path = join(root, 'target.txt')
  const gitDir = join(history.stateRoot, 'workspaces', 'workspace', 'history.git')
  const git = (args: string[], input?: Buffer) => execFileSync('git', ['--git-dir', gitDir, ...args], { input, windowsHide: true })
  const prepare = (callId: string, before: Buffer | null, after: Buffer | null) => history.prepare('workspace', callId, [{ absolutePath: path, rootPath: root, before, after }], { digest: callId, reply: { ok: true } })
  const validate = (target: string) => { assert.equal(target, path); return Promise.resolve(target) }
  return { history, root, path, gitDir, git, prepare, validate }
}

test('history stores zstd Git blobs and resolves prepared writes using original bytes, including deletion', async t => {
  const { history, path, git, prepare } = await setup(t)
  const before = Buffer.from([0, 255, 10, 128, 1])
  const after = Buffer.from('A new body\0'.repeat(200))
  await writeFile(path, before)
  const record = await prepare('write', before, after)
  const file = record.files[0]
  assert.ok(file?.afterOid && file.beforeOid)
  assert.equal(record.version, 2)
  assert.equal(file.afterSha256, createHash('sha256').update(after).digest('hex'))
  assert.equal(file.afterSize, after.length)
  const stored = git(['cat-file', 'blob', file.afterOid])
  assert.deepEqual(decodeBytes(stored), after)
  assert.notDeepEqual(stored, after)
  assert.deepEqual(await history.readBlob('workspace', file.beforeOid), before)
  assert.deepEqual(decodeJson(git(['show', 'refs/lens/calls/write:meta.json.zst'])), record)
  assert.equal((await history.describe('workspace', ['write'], target => Promise.resolve(target))).calls[0]?.status, 'ABORTED')
  assert.equal((await history.read('workspace', 'write'))?.status, 'PREPARED')
  await writeFile(path, after)
  assert.deepEqual(await history.replay('workspace', 'write', 'write'), { ok: true })
  assert.equal((await history.read('workspace', 'write'))?.status, 'COMMITTED')
  await assert.rejects(history.replay('workspace', 'write', 'different'), /different arguments/u)
  const deletion = await prepare('delete-file', after, null)
  await unlink(path)
  assert.equal((await history.resolvePending(deletion)).status, 'COMMITTED')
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
  assert.equal((await history.resolvePending(record)).status, 'UNKNOWN')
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
  assert.deepEqual(await history.replay('workspace', 'create-empty', 'create-empty'), { ok: true })
  await history.revert('workspace', ['create-empty'], 'remove-empty', false, validate)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await history.revert('workspace', ['remove-empty'], 'restore-empty', false, validate)
  assert.deepEqual(await readFile(path), Buffer.alloc(0))
})

test('history rejects legacy storage and unsupported record versions without rewriting them', async t => {
  const { history, gitDir, git, prepare } = await setup(t)
  const record = await prepare('first', null, Buffer.from('data'))
  const legacy = encodeJson({ ...record, version: 1 })
  const metaOid = git(['hash-object', '-w', '--stdin'], legacy).toString().trim()
  const tree = git(['mktree'], Buffer.from(`100644 blob ${metaOid}\tmeta.json.zst\n`)).toString().trim()
  const commit = git(['-c', 'user.name=Storage Test', '-c', 'user.email=test@localhost', 'commit-tree', tree, '-m', 'legacy']).toString().trim()
  git(['update-ref', 'refs/lens/calls/first', commit])
  await assert.rejects(history.read('workspace', 'first'), /Unsupported file history record/u)
  git(['config', '--unset', 'lens.storageVersion'])
  const reopened = new FileHistory(history.stateRoot)
  await assert.rejects(reopened.read('workspace', 'first'), /Unsupported file history storage/u)
  assert.equal(execFileSync('git', ['--git-dir', gitDir, 'rev-parse', 'refs/lens/calls/first']).toString().trim(), commit)
})
