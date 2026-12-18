import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
    const terminalId = () => `terminal_${randomUUID()}`
    const disconnected = terminalId()
    const quoted = terminalId()
    const rpc = (name: string, input: Record<string, unknown> = {}, ready?: (metadata: grpc.Metadata) => void) => {
      const method = definition[name]
      assert.ok(method)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = client.makeUnaryRequest(method.path, method.requestSerialize, method.responseDeserialize, input, metadata,
          { deadline: Date.now() + 5000 }, (error, value) => error ? reject(error) : resolve(value as Record<string, unknown>))
        if (ready) request.once('metadata', ready)
        if (input.terminal_id === disconnected && input.action === 'start') request.once('metadata', () => request.cancel())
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
      agent_id: 'agent', allowed_actions: ['Glob', 'ReadFile', 'Grep', 'ListShells', 'RunCommand', 'ListTerminals'], ttl_ms: 20000 })
    metadata.set('x-lens-grant-id', String(grant.grant_id))
    const catalog = await rpc('ListShells', { workspace_id: 'workspace', workspace_paths: [workspace] })
    const selected = (catalog.shells as { kind: string; executable: string }[]).find(shell => shell.kind === 'custom')
    assert.ok(selected)
    const terminal = { workspace_paths: [workspace], terminal_id: terminalId() }
    const start = { ...terminal, action: 'start', launch_call_id: 'launch', shell_executable_path: selected.executable }
    const io = (args: Record<string, unknown>) => rpc('RunCommand', { ...terminal, action: 'read', ...args })
    const output = (result: Record<string, unknown>, source: string) => Buffer.concat(
      (result.events as { source: string; data: Buffer }[]).filter(event => event.source === source).map(event => event.data)).toString()
    async function waitExit(terminal_id: string) {
      let page = await io({ terminal_id })
      while (page.running) {
        await io({ terminal_id, revision: page.revision, offset: page.next_offset, event_index: page.next_event_index, wait_ms: 1000 })
        page = await io({ terminal_id })
      }
      return page
    }
    await rpc('RunCommand', { ...start, terminal_id: quoted, cwd: '.', command: 'console.log("quoted script with spaces")' })
    const result = await waitExit(quoted)
    assert.equal(output(result, 'stdout').trim(), 'quoted script with spaces')
    const ready = Promise.withResolvers<grpc.Metadata>()
    await rpc('RunCommand', { ...start, stdin_open: true, output_limit_bytes: 3,
      command: "process.stdin.on('data', b => process.stdout.write(b)).on('end', () => console.error('bye'))" }, ready.resolve)
    assert.deepEqual((await ready.promise).get('x-lens-terminal-id'), [terminal.terminal_id])
    const listed = await rpc('ListTerminals', { workspace_paths: [workspace] })
    assert.ok((listed.terminals as Record<string, unknown>[]).some(entry => entry.terminal_id === terminal.terminal_id && entry.running))
    await io({ action: 'input', input: '中文' })
    let snapshot = await io({})
    for (let i = 0; !snapshot.total_bytes && i < 100; i++) { await delay(10); snapshot = await io({}) }
    assert.equal(output(snapshot, 'stdout'), '中文')
    assert.equal(snapshot.running, true)
    assert.equal(snapshot.over_limit, true)
    assert.equal(snapshot.unread_offset, 3)
    assert.equal(snapshot.unread_bytes, 6)
    assert.equal(output(await io({ offset: snapshot.unread_offset }), 'stdout'), '文')
    const acknowledged = await io({ action: 'ack', offset: 3, end_offset: 6 })
    assert.equal(acknowledged.unread_bytes, 3)
    assert.equal(acknowledged.unread_offset, 6)
    assert.equal(acknowledged.over_limit, true)
    assert.equal(output(await io({ offset: 0 }), 'stdout'), '中文')
    const restored = await io({ action: 'ack', offset: 0, end_offset: 6 })
    assert.equal(restored.unread_bytes, 0)
    assert.equal(restored.over_limit, false)
    await io({ action: 'input', input: '!' })
    await io({ action: 'eof' })
    const completed = await waitExit(terminal.terminal_id)
    const delta = await io({ offset: snapshot.next_offset, event_index: snapshot.next_event_index })
    assert.equal(output(delta, 'stdout'), '!')
    assert.equal(output(delta, 'stderr').trim(), 'bye')
    assert.equal(output(completed, 'stdout'), '中文!')
    assert.equal(completed.exit_code, 0)
    assert.deepEqual(completed.read_ranges, [{ start: 0, end: 6 }])
    await assert.rejects(io({ action: 'input', input: 'late' }), /closed/)
    await io({ action: 'release', end_offset: completed.total_bytes })
    assert.equal(output(await io({}), 'stdout'), '中文!')
    const afterRelease = await rpc('ListTerminals', { workspace_paths: [workspace] })
    assert.ok(!(afterRelease.terminals as Record<string, unknown>[]).some(entry => entry.terminal_id === terminal.terminal_id))
    const stop = terminalId()
    await rpc('RunCommand', { ...start, terminal_id: stop, command: 'setInterval(()=>{}, 1000)' })
    await io({ terminal_id: stop, action: 'kill' })
    assert.equal((await waitExit(stop)).signal, 'CANCELLED')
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
    const grep = (options: Record<string, unknown>) => rpc('Grep', { workspace_paths: [workspace], ...options })
    await writeFile(join(workspace, 'page.ts'), 'a'.repeat(1024 * 1024 - 2) + '\n前文\nxxNeedle\nmatch\nend')
    const found = await grep({ pattern: 'Needle', column: true, context: 1, include: ['*.ts', '*.txt'], exclude: ['s*.txt'] })
    const rows = found.matches as { line: number; text: string; column?: number; context?: boolean }[]
    assert.deepEqual(rows.map(row => row.text), ['前文', 'xxNeedle', 'match'])
    assert.equal(rows[1]?.column, 3)
    assert.equal(rows[2]?.context, true)
    const limited = await grep({ path: 'page.ts', pattern: 'Needle', max_bytes_per_file: 1048576 })
    assert.deepEqual(limited.truncation_reasons, ['max_bytes_per_file'])
    const multiline = await grep({ path: 'page.ts', pattern: 'Needle\\nmatch', multiline: true, context: 1, before_context: 0 })
    assert.deepEqual((multiline.matches as { line: number }[]).map(row => row.line), [3, 4, 5])
    const totals = await grep({ path: 'page.ts', pattern: 'Needle', invert_match: true, output_mode: 'count' })
    assert.equal((totals.matches as { count: number }[])[0]?.count, 4)
    const files = await grep({ pattern: 'e', include: ['*.ts', '*.txt'], exclude: ['*.ts', 'c*.txt'], output_mode: 'files', max_results: 1 })
    assert.deepEqual(files.truncation_reasons, ['max_results'])
    const glob = await rpc('Glob', { workspace_paths: [workspace], patterns: ['[ps]*.{ts,txt}', 'c*.txt'], exclude: ['sample.*'] })
    assert.deepEqual(glob.matches, [await realpath(join(workspace, 'chars.txt')), await realpath(join(workspace, 'page.ts'))])
    const longLine = 'x'.repeat(6 * 1024 * 1024)
    for (const name of ['a.json', 'b.json', 'c.json']) await writeFile(join(workspace, name), longLine)
    const bounded = await rpc('Grep', { pattern: 'xx', literal: true, glob: '*.json', workspace_paths: [workspace], max_bytes_per_file: 8 * 1024 * 1024 })
    assert.equal(bounded.count, 2)
    assert.equal(bounded.truncated, true)
    assert.deepEqual(bounded.truncation_reasons, ['output_bytes'])
    // Losing the launch RPC and its short-lived grant leaves the process
    // accessible to a new grant. Explicit scope revocation still reaches it.
    const install = async (ttl_ms: number) => {
      const lease = await rpc('InstallGrant', { scope_id: 'fixture', scope_epoch: 1, executor_boot_id: identity.executor_boot_id,
        core_boot_id: 'fixture-boot', run_id: 'run', workspace_id: 'workspace', workspace_paths: [workspace], agent_id: 'agent',
        allowed_actions: ['RunCommand', 'ListTerminals'], ttl_ms })
      metadata.set('x-lens-grant-id', String(lease.grant_id))
    }
    await install(1000)
    await assert.rejects(rpc('RunCommand', { ...start, terminal_id: disconnected, stdin_open: true,
      command: 'setInterval(()=>{}, 1000)', timeout_ms: 10000 }), { code: grpc.status.CANCELLED })
    await delay(1100)
    await install(5000)
    assert.equal((await io({ terminal_id: disconnected })).running, true)
    const revoked = await rpc('RevokeScope', { scope_id: 'fixture', scope_epoch: 2 })
    assert.equal(revoked.cancelled_operations, 1)
    assert.equal((await rpc('Shutdown')).status, 'stopping')
    assert.equal((await exited)[0], 0)
  } finally {
    client.close()
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited }
  }
})
