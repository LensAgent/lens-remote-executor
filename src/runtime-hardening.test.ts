import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAudit } from './audit.ts'
import { runProcess } from './execution/process.ts'
import { terminalInput } from './execution/terminal-input.ts'
import { TerminalLog } from './execution/terminal-log.ts'
import { shellInvocation, type ConfiguredShell } from './execution/shells.ts'
import { WatchedFile } from './watched-file.ts'

test('WatchedFile ignores late reload results after close and deduplicates identical content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-watched-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'control.json')
  await writeFile(path, '{"v":1}')
  let updates = 0
  let errors = 0
  let releaseParse!: () => void
  const parsing = new Promise<void>(resolve => { releaseParse = resolve })
  const watched = new WatchedFile({
    path,
    parse: async (source) => {
      if (source.includes('2')) await parsing
      return JSON.parse(source) as { v: number }
    },
    onUpdate: () => { updates++ },
    onError: () => { errors++ },
    pollIntervalMs: 50
  })
  await watched.start()
  assert.equal(updates, 1)
  await watched.reload()
  assert.equal(updates, 1)
  await writeFile(path, '{"v":2}')
  const inFlight = watched.reload()
  watched.close()
  releaseParse()
  await inFlight
  assert.equal(updates, 1)
  assert.equal(errors, 0)
})

test('shellInvocation enforces 32 configured shell cap against PATH discovery', async () => {
  const configured: ConfiguredShell[] = Array.from({ length: 32 }, (_, i) => ({
    executable: `C:\\custom\\shell-${i}.exe`,
    scriptArgs: ['-c']
  }))
  const candidate = process.platform === 'win32' ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : '/bin/sh'
  await assert.rejects(
    shellInvocation(candidate, 'echo ok', new AbortController().signal, configured),
    /no longer available/i
  )
})

test('terminalInput accepts + modifiers and rejects malformed ++', () => {
  assert.equal(terminalInput({ action: 'keys', keys: ['+', 'Alt++', 'Shift++'] }, false, false), '+\x1b++')
  assert.throws(() => terminalInput({ action: 'keys', keys: ['++'] }, false, false), /Unsupported key modifier/i)
  assert.throws(() => terminalInput({ action: 'keys', keys: ['Ctrl+'] }, false, false), /Unsupported terminal key/i)
})

test('TerminalLog bounds disjoint read ranges and spool size', () => {
  const log = new TerminalLog(80, 24, 1024)
  try {
    log.append('stdout', Buffer.alloc(10_000, 'a'))
    for (let i = 0; i < 4096; i++) log.acknowledge(i * 2, i * 2 + 1)
    assert.throws(() => log.acknowledge(9000, 9001), /Too many disjoint/i)
  } finally {
    log.close()
  }
})

test('runProcess reports cancelled instead of timedOut when aborted before deadline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-proc-cancel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30)
  timer.unref()
  const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], root, 5000, 65536, controller.signal)
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
})

test('openAudit bounds queued writes and recovers after missing parent directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-audit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sink = await openAudit(join(root, 'missing-audit.json'), join(root, 'logs'))
  for (let i = 0; i < 10; i++) sink.record('security', 'evt', { seq: i })
  await sink.close()
  assert.doesNotThrow(() => sink.record('security', 'after', { seq: 11 }))
  await sink.close()
})
