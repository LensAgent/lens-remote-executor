import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ResourceBoundaryError, resolveProtectedResources, WorkspaceFiles } from './filesystem.ts'
import { isProtectedPath, isUncPath, validateCallerPath } from './path-utils.ts'
import { RequestError } from './request-error.ts'

test('validateCallerPath rejects NUL bytes on every platform', () => {
  assert.throws(() => validateCallerPath('src/file\0.ts'), RequestError)
})

test('validateCallerPath rejects Windows UNC bypasses, bare drives, device names, ADS and trailing dots/spaces', { skip: process.platform !== 'win32' }, () => {
  for (const mixedUnc of ['\\\\host\\share\\a', '//host/share/a', '/\\host\\share\\a', '\\/host/share/a']) {
    assert.equal(isUncPath(mixedUnc), true, mixedUnc)
    assert.throws(() => validateCallerPath(mixedUnc, false), (error: unknown) =>
      error instanceof RequestError && error.kind === 'permission_denied', mixedUnc)
  }
  assert.doesNotThrow(() => validateCallerPath('\\\\host\\share\\a', true))
  for (const bad of [
    '\\\\.\\COM1', '\\\\?\\C:\\file.txt', '\\\\.', '\\\\?', '//.', '//?',
    'C:', 'D:', 'C:relative.txt',
    'notes.txt:ads', 'dir/file.txt:stream',
    'foo.', 'dir/bar ', 'dir /file.txt',
    'CON', 'PRN', 'AUX', 'NUL', 'con.txt', 'nul.json', 'COM1', 'com9.log', 'LPT1', 'lpt0', 'CONIN$', 'CONOUT$'
  ]) {
    assert.throws(() => validateCallerPath(bad, true), RequestError, `expected rejection for ${bad}`)
  }
  for (const good of ['src/console.ts', 'nullable.ts', 'common.ts', 'sub/auxillary.txt', 'C:\\workspace\\ok.txt']) {
    assert.doesNotThrow(() => validateCallerPath(good, false), good)
  }
})

test('isProtectedPath guards exact matches and nested descendants for file, file_family and directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-protect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const controlFile = join(root, 'config', 'audit.json')
  const dbFile = join(root, 'state', 'core.db')
  const managedDir = join(root, 'managed')
  const resources = [
    { path: controlFile, kind: 'file' as const },
    { path: dbFile, kind: 'file_family' as const },
    { path: managedDir, kind: 'directory' as const }
  ]

  assert.equal(isProtectedPath(resources, controlFile), true)
  assert.equal(isProtectedPath(resources, join(controlFile, 'child')), true)
  assert.equal(isProtectedPath(resources, `${controlFile}.bak`), false)

  assert.equal(isProtectedPath(resources, dbFile), true)
  assert.equal(isProtectedPath(resources, join(dbFile, 'child')), true)
  assert.equal(isProtectedPath(resources, `${dbFile}.bak`), true)
  assert.equal(isProtectedPath(resources, join(`${dbFile}.tmp`, 'nested')), true)
  assert.equal(isProtectedPath(resources, `${dbFile}2`), false)

  assert.equal(isProtectedPath(resources, managedDir), true)
  assert.equal(isProtectedPath(resources, join(managedDir, 'deep', 'file')), true)
})

test('WorkspaceFiles enforces post-realpath protection, blocks file squatting, and avoids out-of-root existence oracles', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-ws-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const parent = join(root, 'parent')
  const ws = join(parent, 'workspace')
  const outside = join(root, 'outside')
  const secretDir = join(parent, 'secret')
  const uncreatedAudit = join(ws, 'audit.json')
  await mkdir(ws, { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(secretDir, { recursive: true })
  await writeFile(join(outside, 'existing.txt'), 'secret')

  const linkToSecret = join(parent, 'link-secret')
  await symlink(secretDir, linkToSecret, process.platform === 'win32' ? 'junction' : 'dir')

  const protections = await resolveProtectedResources([
    { path: secretDir, kind: 'directory' },
    { path: uncreatedAudit, kind: 'file' }
  ])
  const files = new WorkspaceFiles(parent, undefined, [], [], () => undefined, protections)

  await assert.rejects(files.validateRoots([linkToSecret]), ResourceBoundaryError)
  await assert.rejects(files.targetInRoots([ws], join(uncreatedAudit, 'nested')), ResourceBoundaryError)

  await assert.rejects(files.existingInRoots([ws], join(outside, 'existing.txt')), ResourceBoundaryError)
  await assert.rejects(files.existingInRoots([ws], join(outside, 'missing.txt')), ResourceBoundaryError)
  await assert.rejects(files.browseParent(join('..', 'outside')), ResourceBoundaryError)
  await assert.rejects(files.browseParent(join('..', 'does-not-exist')), ResourceBoundaryError)
})
