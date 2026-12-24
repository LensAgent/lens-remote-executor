import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as grpc from '@grpc/grpc-js'
import { ExecutorAccess } from './authorization.ts'
import { ExecutionGrants } from './execution-grants.ts'
import { withPairLock, writePairDocument } from './pair-lock.ts'
import { resolveProtectedResources, WorkspaceFiles, writeAtomic } from './filesystem.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lens-executor-pair-'))
  const path = join(root, 'pair.json')
  const access = await ExecutorAccess.load(path)
  t.after(async () => { access.close(); await rm(root, { recursive: true, force: true }) })
  const metadata = new grpc.Metadata()
  metadata.set('x-lens-client-kind', 'native'); metadata.set('x-lens-client-mac', '01:02:03:04:05:06'); metadata.set('x-lens-hardware-id', 'fixture-core')
  const edit = async (change: (record: Record<string, unknown>) => Record<string, unknown>) => {
    await withPairLock(path, async () => {
      const doc = JSON.parse(await readFile(path, 'utf8')) as { revision: number; clients: Record<string, unknown>[] }
      doc.clients = doc.clients.map(change); doc.revision += 1
      await writePairDocument(path, doc)
    })
    await access.reload()
  }
  const pair = async () => {
    const start = access.start(metadata, 'ipv4:127.0.0.1:40000')
    metadata.set('x-lens-core-credential', String(start.credential))
    await access.confirm(metadata, String(start.request_id))
    await edit(record => ({ ...record, state: 'active', isVerified: true }))
    return access.authenticate(metadata)
  }
  return { root, path, access, metadata, edit, pair }
}

test('pair approval is possible only after possession confirmation; duplicate confirmation is safe', async t => {
  const { access, metadata, path, edit } = await fixture(t)
  const start = access.start(metadata, 'ipv4:127.0.0.1:40000')
  assert.equal((JSON.parse(await readFile(path, 'utf8')) as { clients: unknown[] }).clients.length, 0)
  await assert.rejects(access.confirm(metadata, String(start.request_id)), /PAIR_REQUEST_INVALID/u)
  metadata.set('x-lens-core-credential', String(start.credential))
  assert.equal((await access.confirm(metadata, String(start.request_id))).status, 'pending')
  const before = await readFile(path, 'utf8')
  await access.confirm(metadata, String(start.request_id))
  assert.equal(await readFile(path, 'utf8'), before)
  assert.throws(() => access.authenticate(metadata), /CLIENT_UNVERIFIED/u)
  await edit(record => ({ ...record, state: 'active', isVerified: true }))
  assert.equal(access.authenticate(metadata).state, 'active')
  const impostor = metadata.clone(); impostor.remove('x-lens-core-credential')
  assert.throws(() => access.authenticate(impostor), /CLIENT_CREDENTIAL_INVALID/u)
  assert.throws(() => access.start(impostor, 'ipv4:127.0.0.1:40001'), /CLIENT_RECOVERY_REQUIRED/u)
})

test('revocation is not auto approval, and explicit recovery retains authorization generations', async t => {
  const { access, metadata, edit, pair } = await fixture(t)
  await pair()
  await edit(record => ({ ...record, state: 'revoked', isVerified: false, auth_epoch: 1, policy_revision: 2 }))
  assert.throws(() => access.start(metadata, 'ipv4:127.0.0.1:40001'), /CLIENT_REVOKED/u)
  await edit(record => ({ ...record, state: 'pending', credentialHash: null, request_id: null, request_expires_at: null, auto_approve: false }))
  assert.equal(access.status(metadata).status, 'reset')
  const stale = access.start(metadata, 'ipv4:127.0.0.1:40001')
  await edit(record => ({ ...record, auth_epoch: 2, policy_revision: 3 }))
  metadata.set('x-lens-core-credential', String(stale.credential))
  await assert.rejects(access.confirm(metadata, String(stale.request_id)), /PAIR_REQUEST_INVALID/u)
  const start = access.start(metadata, 'ipv4:127.0.0.1:40001')
  metadata.set('x-lens-core-credential', String(start.credential))
  await access.confirm(metadata, String(start.request_id))
  await edit(record => ({ ...record, state: 'active', isVerified: true }))
  assert.equal(access.authenticate(metadata).auth_epoch, 2)
  assert.equal(access.authenticate(metadata).policy_revision, 3)
})

test('remote pairing requires approval and invalid authority storage fails closed', async t => {
  const { access, metadata, path } = await fixture(t)
  const start = access.start(metadata, 'ipv4:192.0.2.5:40000')
  metadata.set('x-lens-core-credential', String(start.credential))
  await access.confirm(metadata, String(start.request_id))
  const document = JSON.parse(await readFile(path, 'utf8')) as { clients: { auto_approve: boolean }[] }
  assert.equal(document.clients[0]?.auto_approve, false)
  await writeFile(path, '{invalid')
  await assert.rejects(access.reload())
  assert.throws(() => access.authenticate(metadata), /AUTHORIZATION_UNAVAILABLE/u)
})

test('grants bind owner, resource, action, boot and synchronized scope and cancel revoked work', async t => {
  const { access, metadata, pair, root } = await fixture(t)
  const principal = await pair()
  const grants = new ExecutionGrants(access, (_principal, roots) => Promise.resolve(roots))
  t.after(() => grants.close())
  const input = { scope_id: 'client-scope', scope_epoch: 3, core_boot_id: 'core-boot', executor_boot_id: grants.bootId, run_id: 'run-one', project_id: 'project-one', task_id: 'task-one', workspace_id: 'workspace-one', workspace_paths: [root], allowed_actions: ['ReadFile'], ttl_ms: 20000 }
  await assert.rejects(grants.install(principal, input), /SCOPE_NOT_SYNCHRONIZED/u)
  grants.revoke(principal, 'client-scope', 3)
  const installed = await grants.install(principal, input)
  const grant = grants.get(principal, String(installed.grant_id))
  const controller = new AbortController()
  const bound = grants.bind(grant, 'ReadFile', { workspace_paths: ['untrusted-substitution'], path: 'file' }, controller)
  assert.deepEqual(bound.request.workspace_paths, [root])
  assert.throws(() => grants.get({ ...principal, client_id: 'other-core' }, grant.id), /GRANT_INVALID/u)
  assert.throws(() => grants.get(principal, grant.id, 'other-core-boot'), /CORE_BOOT_MISMATCH/u)
  assert.throws(() => grants.bind(grant, 'RunCommand', {}, controller), /EXECUTOR_ACTION_DENIED/u)
  assert.throws(() => grants.bind(grant, 'ReadFile', { workspace_id: 'other-workspace' }, controller), /WORKSPACE_NOT_AUTHORIZED/u)
  await assert.rejects(grants.install(principal, { ...input, executor_boot_id: 'previous-boot' }), /EXECUTOR_BOOT_CHANGED/u)
  const result = grants.revoke(principal, 'client-scope', 4)
  assert.equal(result.cancelled_operations, 1)
  assert.equal(controller.signal.aborted, true)
  assert.throws(() => grants.renew(principal, { grant_id: grant.id, scope_epoch: 3, ttl_ms: 20000 }), /GRANT_INVALID/u)
  await assert.rejects(grants.install(principal, input), /SCOPE_NOT_SYNCHRONIZED/u)
  assert.throws(() => grants.revoke(principal, 'client-scope', 3), /SCOPE_VERSION_STALE/u)
  assert.equal(access.authenticate(metadata).state, 'active')
})

test('an expired lease cannot be renewed or reset by a delayed absolute deadline', async t => {
  const { access, pair } = await fixture(t)
  const principal = await pair()
  const grants = new ExecutionGrants(access, (_principal, roots) => Promise.resolve(roots))
  t.after(() => grants.close())
  grants.revoke(principal, 'scope', 0)
  const installed = await grants.install(principal, { scope_id: 'scope', scope_epoch: 0, core_boot_id: 'boot', executor_boot_id: grants.bootId, run_id: 'run', allowed_actions: ['ReadFile'], workspace_paths: [], ttl_ms: 10000 })
  const grant = grants.get(principal, String(installed.grant_id))
  const controller = new AbortController(); grants.bind(grant, 'ReadFile', {}, controller)
  grant.deadline = performance.now() - 1
  assert.throws(() => grants.renew(principal, { grant_id: grant.id, scope_epoch: 0, ttl_ms: 10000 }), /GRANT_EXPIRED/u)
  grants.close()
  assert.equal(controller.signal.aborted, true)
})

test('authorization revoked during write preparation prevents the atomic file commit', async t => {
  const { root } = await fixture(t)
  const path = join(root, 'commit.txt')
  await writeFile(path, 'original')
  let checks = 0
  await assert.rejects(writeAtomic(path, Buffer.from('replacement'), false, () => {
    if (++checks > 1) throw new Error('authorization revoked')
  }), /authorization revoked/u)
  assert.equal(await readFile(path, 'utf8'), 'original')
})

test('Pair lock serializes concurrent writers even with a legacy lock directory', async t => {
  const { root } = await fixture(t)
  const path = join(root, 'counter.json'), lock = `${path}.lock`
  await mkdir(lock)
  await writeFile(path, '0')
  let active = 0
  await Promise.all(Array.from({ length: 12 }, () => withPairLock(path, async () => {
    active += 1
    try {
      const before = Number(await readFile(path, 'utf8'))
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(active, 1)
      await writeFile(path, String(before + 1))
    } finally { active -= 1 }
  })))
  assert.equal(await readFile(path, 'utf8'), '12')
})

test('Workspace file operations cannot read or replace real Pair controls, aliases, or managed state', async t => {
  const { root, path } = await fixture(t)
  const before = await readFile(path, 'utf8')
  const managed = join(root, 'managed'), nested = join(managed, 'nested')
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'record'), 'private')
  const protections = await resolveProtectedResources([{ path, kind: 'file' }, { path: managed, kind: 'directory' }])
  const files = new WorkspaceFiles(root, undefined, [], [], () => undefined, protections)
  for (const fullAccess of [false, true]) {
    await assert.rejects(files.read([root], path, fullAccess), /control resources/u)
    await assert.rejects(files.planEdit([root], path, 'rewrite', '{}', [], fullAccess), /control resources/u)
    await assert.rejects(files.read([root], join(nested, 'record'), fullAccess), /control resources/u)
  }
  assert.equal(await readFile(path, 'utf8'), before)
  const ordinary = `${path}.notes`
  await writeFile(ordinary, 'ordinary')
  assert.equal((await files.read([root], ordinary, false)).content, 'ordinary')
  const alias = join(root, 'managed-alias')
  await symlink(managed, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(files.read([root], join(alias, 'nested', 'record'), false), /control resources/u)
  const walked = []
  for await (const file of files.walk([root], '.', true, false)) walked.push(file.absolutePath)
  assert.ok(walked.some(file => file.endsWith('pair.json.notes')))
  assert.ok(!walked.some(file => file.endsWith('pair.json') || file.endsWith('record')))
})

test('ExecutorAccess rejects active records without credentialHash and malformed request_expires_at', async t => {
  const { access, path, pair } = await fixture(t)
  await pair()
  await withPairLock(path, async () => {
    const doc = JSON.parse(await readFile(path, 'utf8')) as { revision: number; clients: Record<string, unknown>[] }
    doc.clients = doc.clients.map(record => ({ ...record, credentialHash: null }))
    doc.revision += 1
    await writePairDocument(path, doc)
  })
  await assert.rejects(access.reload())

  await withPairLock(path, async () => {
    const doc = JSON.parse(await readFile(path, 'utf8')) as { revision: number; clients: Record<string, unknown>[] }
    doc.clients = doc.clients.map(record => ({
      ...record,
      state: 'pending',
      isVerified: false,
      credentialHash: 'a'.repeat(64),
      request_expires_at: 'not-a-date'
    }))
    doc.revision += 1
    await writePairDocument(path, doc)
  })
  await assert.rejects(access.reload())
})

test('ExecutionGrants.revoke cancels active-grant tracked processes', async t => {
  const { access, pair, root } = await fixture(t)
  const principal = await pair()
  const grants = new ExecutionGrants(access, (_principal, roots) => Promise.resolve(roots))
  t.after(() => grants.close())
  grants.revoke(principal, 'proc-scope', 1)
  const installed = await grants.install(principal, {
    scope_id: 'proc-scope', scope_epoch: 1, core_boot_id: 'core-boot', executor_boot_id: grants.bootId,
    run_id: 'run-p', project_id: 'proj-p', task_id: 'task-p', workspace_id: 'ws-p', workspace_paths: [root],
    allowed_actions: ['RunCommand'], ttl_ms: 20000
  })
  const grant = grants.get(principal, String(installed.grant_id))
  const procController = new AbortController()
  const release = grants.trackProcess(grant, procController)
  const revoked = grants.revoke(principal, 'proc-scope', 2)
  assert.equal(revoked.cancelled_operations, 1)
  assert.equal(procController.signal.aborted, true)
  release()
})
