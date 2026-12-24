import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { literalEdits } from './file-edits.ts'
import { openRegularFile, readEditableFile, WorkspaceFiles, writeAtomic } from './filesystem.ts'
import { FileHistory } from './history.ts'
import { executePatch } from './patch-transaction.ts'
import { RequestError } from './request-error.ts'

test('executePatch rolls back written files even when later file fails due to revoked authorization', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-patch-tx-'))
  const stateDir = await mkdtemp(join(tmpdir(), 'lens-patch-state-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  })
  const first = join(root, 'a.txt')
  const second = join(root, 'b.txt')
  await writeFile(first, 'one\n')
  await writeFile(second, 'two\n')
  const files = new WorkspaceFiles(root)
  const history = new FileHistory(stateDir)
  const patch = [
    '*** Begin Patch',
    '*** Update File: a.txt',
    '@@',
    '-one',
    '+ONE',
    '*** Update File: b.txt',
    '@@',
    '-two',
    '+TWO',
    '*** End Patch'
  ].join('\n')

  let prepared = false
  let revoked = false
  const prepare = history.prepare.bind(history)
  history.prepare = async (...args) => {
    const rec = await prepare(...args)
    prepared = true
    return rec
  }
  let postPrepareChecks = 0
  await assert.rejects(executePatch(files, history, [root], false, 'workspace', 'call-abort', 'digest-1', patch, () => {
    if (revoked) throw new RequestError('Grant revoked.', 'permission_denied')
    if (prepared && ++postPrepareChecks === 2) {
      revoked = true
      throw new RequestError('Grant revoked.', 'permission_denied')
    }
  }), (error: unknown) => error instanceof RequestError && error.kind === 'permission_denied')

  assert.equal(await readFile(first, 'utf8'), 'one\n')
  assert.equal(await readFile(second, 'utf8'), 'two\n')
  assert.equal((await history.read('workspace', 'call-abort'))?.status, 'ABORTED')
})

test('writeAtomic enforces createOnly conflict and skips symlink mode on POSIX', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-atomic-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'existing.txt')
  await writeFile(target, 'keep')
  await assert.rejects(writeAtomic(target, Buffer.from('overwrite'), true), (error: unknown) =>
    error instanceof RequestError && error.kind === 'conflict')
  assert.equal(await readFile(target, 'utf8'), 'keep')

  if (process.platform !== 'win32') {
    const brokenLink = join(root, 'broken-link')
    await symlink(join(root, 'nowhere'), brokenLink)
    await writeAtomic(brokenLink, Buffer.from('safe'))
    const info = await lstat(brokenLink)
    assert.notEqual(info.mode & 0o777, 0o777)
    assert.equal(info.mode & 0o111, 0)
    await chmod(brokenLink, 0o600)
    await writeAtomic(brokenLink, Buffer.from('keep-mode'))
    assert.equal((await lstat(brokenLink)).mode & 0o777, 0o600)
  }
})

test('openRegularFile and readEditableFile map ENOENT to RequestError not_found', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-regular-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const missing = join(root, 'missing.txt')
  await assert.rejects(openRegularFile(missing), (error: unknown) =>
    error instanceof RequestError && error.kind === 'not_found')
  await assert.rejects(readEditableFile(missing, 'missing.txt'), (error: unknown) =>
    error instanceof Error && 'details' in error && (error.details as { code?: string }).code === 'FILE_NOT_FOUND')
})

test('literalEdits preserves BOM and CRLF endings across replace_all', () => {
  const source = '\uFEFFalpha\r\nbeta\r\nalpha\r\n'
  const updated = literalEdits('sample.txt', source, [{ old_string: 'alpha\nbeta', new_string: 'gamma\ndelta', replace_all: true }])
  assert.equal(updated, '\uFEFFgamma\r\ndelta\r\nalpha\r\n')
})
