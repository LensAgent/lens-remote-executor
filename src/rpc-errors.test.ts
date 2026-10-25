import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as grpc from '@grpc/grpc-js'
import { FileOperationError } from './file-edits.ts'
import { ResourceBoundaryError, WorkspaceFiles } from './filesystem.ts'
import { BusinessPolicyError } from './business-policy.ts'
import { DirectoryPolicyError } from './directory-policy.ts'
import { RequestError } from './request-error.ts'
import { asServiceError, serviceError } from './rpc-errors.ts'

test('RPC error conversion keeps expected refusal and history conflict semantics', () => {
  for (const [kind, code] of [['invalid_argument', grpc.status.INVALID_ARGUMENT], ['not_found', grpc.status.NOT_FOUND],
    ['permission_denied', grpc.status.PERMISSION_DENIED], ['conflict', grpc.status.ABORTED], ['failed_precondition', grpc.status.FAILED_PRECONDITION]] as const) {
    assert.equal(asServiceError(new RequestError('safe request explanation', kind)).code, code)
  }
  for (const error of [new ResourceBoundaryError('outside workspace'), new BusinessPolicyError('policy refused'), new DirectoryPolicyError('directory refused')]) {
    assert.equal(asServiceError(error).code, grpc.status.PERMISSION_DENIED)
  }
  const details = { code: 'EDIT_NOT_FOUND', path: 'file.txt', message: 'old_string was not found.', edit_index: 1, match_count: 0 }
  const file = asServiceError(new FileOperationError(details))
  assert.equal(file.code, grpc.status.INVALID_ARGUMENT)
  assert.deepEqual(JSON.parse(file.details), details)
  const expected = serviceError('Executor is stopping.', grpc.status.UNAVAILABLE)
  assert.equal(asServiceError(expected), expected)
})

test('internal errno and process failures are sanitized, without trusting arbitrary numeric codes', () => {
  for (const code of ['ENOENT', 'EACCES', 'EPERM', 'EIO', grpc.status.INVALID_ARGUMENT, undefined]) {
    const converted = asServiceError(Object.assign(new Error('private internal diagnostic'), { code }))
    assert.equal(converted.code, grpc.status.INTERNAL)
    assert.equal(converted.message.includes('private internal diagnostic'), false)
    assert.match(converted.message, /^EXECUTOR_INTERNAL:/u)
  }
  for (const code of ['ENOSPC', 'EDQUOT']) assert.equal(asServiceError(Object.assign(new Error('private diagnostic'), { code })).code, grpc.status.RESOURCE_EXHAUSTED)
  assert.equal(asServiceError(new Error('aborted operation'), true).code, grpc.status.CANCELLED)
})

test('Workspace path failures are classified at the input boundary while internal configuration failures stay internal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-rpc-path-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const parent = join(directory, 'parent')
  await mkdir(parent)
  const files = new WorkspaceFiles(parent)
  await assert.rejects(files.validateRoots(['missing']), error => asServiceError(error).code === grpc.status.NOT_FOUND)
  await writeFile(join(parent, 'file'), 'content')
  await assert.rejects(files.validateRoots(['file']), error => asServiceError(error).code === grpc.status.INVALID_ARGUMENT)
  await assert.rejects(files.validateRoots(['..']), error => asServiceError(error).code === grpc.status.PERMISSION_DENIED)
  const actualParent = (await files.validateRoots(['.'])).paths[0]
  assert.ok(actualParent)
  assert.equal(await files.canonical(['.'], 'new-file', false), join(actualParent, 'new-file'))
  await assert.rejects(new WorkspaceFiles(join(directory, 'missing-configured-parent')).validateRoots(['.']), error => asServiceError(error).code === grpc.status.INTERNAL)
})
