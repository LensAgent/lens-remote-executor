import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as loader from '@grpc/proto-loader'
import { withPairLock, writePairDocument } from './pair-lock.js'

test('service pairs, grants a workspace search and drains through the Shutdown RPC', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-service-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'sample.txt'), 'found in workspace')
  const shellConfig = join(root, 'shell config.json')
  await writeFile(shellConfig, JSON.stringify({ shells: [{ executable: process.execPath, scriptArgs: ['-e'] }] }))
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('EXECUTOR_')))
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('./main.ts', import.meta.url))], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: { ...env, EXECUTOR_SHELL_CONFIG_PATH: shellConfig, EXECUTOR_HOST: '127.0.0.1', EXECUTOR_PORT: String(address.port), EXECUTOR_ALLOWED_PARENT_DIR: workspace }
  })
  const exited = once(child, 'exit')
  const service = loader.loadSync(fileURLToPath(new URL('../proto/executor.proto', import.meta.url)), { keepCase: true, longs: Number })
  const definition = service['lens.executor.v1.Executor'] as grpc.ServiceDefinition
  const client = new grpc.Client(`127.0.0.1:${address.port}`, grpc.credentials.createInsecure(), { 'grpc.max_receive_message_length': 16 * 1024 * 1024 })
  try {
    await new Promise<void>((resolve, reject) => client.waitForReady(Date.now() + 10000, e => e ? reject(e) : resolve()))
    const metadata = new grpc.Metadata()
    metadata.set('x-lens-client-kind', 'native')
    metadata.set('x-lens-client-mac', '02:00:00:00:00:01')
    metadata.set('x-lens-hardware-id', 'integration-fixture')
    metadata.set('x-lens-core-boot-id', 'fixture-boot')
    const rpc = (name: string, input: Record<string, unknown> = {}) => {
      const method = definition[name]
      assert.ok(method)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        client.makeUnaryRequest(method.path, method.requestSerialize, method.responseDeserialize, input, metadata,
          { deadline: Date.now() + 5000 }, (error, value) => error ? reject(error) : resolve(value as Record<string, unknown>))
      })
    }
    const identity = await rpc('Identity')
    const pair = await rpc('PairStart')
    metadata.set('x-lens-core-credential', String(pair.credential))
    assert.equal((await rpc('PairConfirm', { request_id: pair.request_id })).status, 'pending')
    const pairPath = join(root, 'config', 'pair.json')
    await withPairLock(pairPath, async () => {
      const document = JSON.parse(await readFile(pairPath, 'utf8')) as { revision: number; clients: Record<string, unknown>[] }
      assert.equal(document.clients.length, 1)
      document.clients = document.clients.map(record => ({ ...record, state: 'active', isVerified: true }))
      document.revision++
      await writePairDocument(pairPath, document)
    })
    for (let i = 0; i < 100 && (await rpc('PairStatus')).status !== 'active'; i++) await delay(20)
    assert.equal((await rpc('Health')).status, 'ok')
    await rpc('RevokeScope', { scope_id: 'fixture', scope_epoch: 1 })
    const grant = await rpc('InstallGrant', { scope_id: 'fixture', scope_epoch: 1, executor_boot_id: identity.executor_boot_id,
      core_boot_id: 'fixture-boot', run_id: 'run', workspace_id: 'workspace', workspace_paths: [workspace],
      allowed_actions: ['Glob', 'ReadFile', 'Grep', 'ListShells', 'RunCommand'], ttl_ms: 20000 })
    metadata.set('x-lens-grant-id', String(grant.grant_id))
    const catalog = await rpc('ListShells', { workspace_id: 'workspace', workspace_paths: [workspace] })
    const selected = (catalog.shells as { kind: string; executable: string }[]).find(shell => shell.kind === 'custom')
    assert.ok(selected)
    const result = await rpc('RunCommand', { workspace_paths: [workspace], cwd: '.', command: 'console.log("quoted script with spaces")', shell_executable_path: selected.executable })
    assert.equal(String(result.stdout).trim(), 'quoted script with spaces')
    const results = await rpc('Grep', { path: '.', workspace_paths: [workspace], pattern: 'found', literal: true })
    assert.equal(results.count, 1)
    assert.equal((results.matches as { text: string }[])[0]?.text, 'found in workspace')
    await writeFile(join(workspace, 'chars.txt'), '你好\nsecond')
    const read = (input: Record<string, unknown>) => rpc('ReadFile', { workspace_paths: [workspace], ...input })
    const batch = await read({ files: [{ path: 'chars.txt', start_line: 2 }, { path: 'chars.txt' }, { path: 'sample.txt' }], max_bytes: 10 })
    assert.deepEqual((batch.files as { content: string }[]).map(page => page.content), ['second', '你'])
    assert.equal(batch.truncated, true)
    assert.ok(batch.evidence)
    await assert.rejects(read({ files: [{ path: 'sample.txt' }, { path: '../config/pair.json' }] }))
    const listing = await read({ path: '.', max_lines: 1 })
    await writeFile(join(workspace, 'extra.txt'), 'extra')
    await assert.rejects(read({ path: '.', offset: listing.next_offset, directory_digest: listing.directory_digest }), /changed/u)
    const longLine = 'x'.repeat(6 * 1024 * 1024)
    for (const name of ['a.json', 'b.json', 'c.json']) await writeFile(join(workspace, name), longLine)
    const bounded = await rpc('Grep', { pattern: 'xx', literal: true, glob: '*.json', workspace_paths: [workspace], max_bytes_per_file: 8 * 1024 * 1024 })
    assert.equal(bounded.count, 2)
    assert.equal(bounded.truncated, true)
    assert.equal((await rpc('Shutdown')).status, 'stopping')
    assert.equal((await exited)[0], 0)
  } finally {
    client.close()
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited }
  }
})
