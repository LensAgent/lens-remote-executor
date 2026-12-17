import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandLimits, commandPageBytes, maximumCommandOutputBytes, maximumCommandTimeoutMs } from './limits.ts'
import { runProcess } from './process.ts'

test('command requests retain defaults and reject values outside server limits', () => {
  assert.deepEqual(commandLimits({}), { timeoutMs: 14400000, outputLimitBytes: 16777216 })
  assert.deepEqual(commandLimits({ timeout_ms: 0, output_limit_bytes: 0 }), commandLimits({}))
  assert.deepEqual(commandLimits({ timeout_ms: maximumCommandTimeoutMs, output_limit_bytes: maximumCommandOutputBytes }), {
    timeoutMs: maximumCommandTimeoutMs, outputLimitBytes: maximumCommandOutputBytes
  })
  for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, '120000']) {
    assert.throws(() => commandLimits({ timeout_ms: value }), /timeout_ms/u)
    assert.throws(() => commandLimits({ output_limit_bytes: value }), /output_limit_bytes/u)
  }
  assert.throws(() => commandLimits({ timeout_ms: maximumCommandTimeoutMs + 1 }), /timeout_ms/u)
  assert.throws(() => commandLimits({ output_limit_bytes: maximumCommandOutputBytes + 1 }), /output_limit_bytes/u)
  assert.ok(commandPageBytes * 3 < 16 * 1024 * 1024)
})

test('noninteractive commands receive EOF on stdin', async () => {
  const result = await runProcess(process.execPath, ['-e', "process.stdin.on('end', () => console.log('EOF')).resume()"], process.cwd(), 5000, 1024)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.trim(), 'EOF')
})

test('command output is bounded across both streams while later output is drained', async () => {
  const result = await runProcess(process.execPath, ['-e', "for(let i=0;i<1000;i++){process.stdout.write('abcdefgh');process.stderr.write('ijklmnop')}"], process.cwd(), 10000, 1024)
  assert.equal(result.exitCode, 0)
  assert.equal(result.startError, null)
  assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), 1024)
  assert.equal(result.totalTruncated, true)
  assert.ok(result.stdoutTruncated || result.stderrTruncated)
})

test('command cancellation and timeout finish only after terminating the process', async () => {
  const alreadyCancelled = new AbortController()
  const reason = new Error('request cancelled before launch')
  alreadyCancelled.abort(reason)
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), 10000, 1024, alreadyCancelled.signal), error => error === reason)
  const controller = new AbortController()
  const cancelled = runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), 10000, 1024, controller.signal)
  controller.abort()
  assert.equal((await cancelled).cancelled, true)
  const timeout = await runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), 30, 1024)
  assert.equal(timeout.timedOut, true)
  assert.equal(timeout.cancelled, false)
})
