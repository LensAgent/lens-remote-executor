import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drainServer } from './shutdown.ts'

test('shutdown grace cancels commands but waits for remaining RPC work without claiming completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const command = new AbortController()
  const file = new AbortController()
  let finish: (error?: Error) => void = () => { throw new Error('drain has not started') }
  let timeouts = 0
  let completed = false
  const draining = drainServer({ tryShutdown: callback => { finish = callback } }, new Set([command]), () => timeouts++, 100)
    .then(() => { completed = true })
  t.mock.timers.tick(99)
  assert.equal(command.signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(command.signal.aborted, true)
  assert.equal(file.signal.aborted, false)
  assert.equal(timeouts, 1)
  assert.equal(completed, false)
  finish()
  await draining
  assert.equal(completed, true)
})

test('successful or failed early shutdown clears the cancellation timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const command = new AbortController()
  let timeouts = 0
  await drainServer({ tryShutdown: callback => callback() }, new Set([command]), () => timeouts++, 100)
  const error = new Error('drain failed')
  await assert.rejects(drainServer({ tryShutdown: callback => callback(error) }, new Set([command]), () => timeouts++, 100), value => value === error)
  t.mock.timers.tick(100)
  assert.equal(command.signal.aborted, false)
  assert.equal(timeouts, 0)
})
