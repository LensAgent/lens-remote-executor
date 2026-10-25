import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { componentIdentity } from './identity.js'

test('identity reports the bundled protocol digest without changing integer versions', async () => {
  const source = (await readFile(new URL('../proto/executor.proto', import.meta.url), 'utf8')).replace(/\r\n/gu, '\n')
  const identity = componentIdentity()
  assert.equal(identity.protocolDigests['core-executor-rpc'], createHash('sha256').update(source).digest('hex'))
  assert.ok(Number.isInteger(identity.protocols['core-executor-rpc']))
})

test('identity captures the actual overridden proto and normalizes platform newlines', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lens-protocol-'))
  try {
    const path = join(directory, 'executor.proto')
    const source = 'syntax = "proto3";\npackage fixture;\n'
    await writeFile(path, source.replace(/\n/gu, '\r\n'))
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      'const { componentIdentity } = await import(process.argv[1]); console.log(componentIdentity().protocolDigests["core-executor-rpc"]);',
      new URL('./identity.ts', import.meta.url).href], { encoding: 'utf8', env: { ...process.env, EXECUTOR_PROTO_PATH: path } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), createHash('sha256').update(source).digest('hex'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})
