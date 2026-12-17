import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { ExecutionGrant } from '../execution-grants.js'
import { RequestError } from '../request-error.js'
import type { ProcessObserver, ProcessResult } from './process.js'

type RecordValue = Readonly<Record<string, unknown>>

// A resource can outlive a Call, but never changes its principal, execution scope or Workspace.
function scope(grant: ExecutionGrant): string {
  return JSON.stringify([grant.owner, grant.ownerEpoch, grant.coreBootId, grant.scopeId, grant.scopeEpoch,
    grant.projectId, grant.taskId, grant.agentId, grant.workspaceId, grant.roots])
}

export class ResourceSessions<T> {
  readonly #items = new Map<string, { scope: string; full: boolean; value: T; expires?: NodeJS.Timeout }>()

  add(id: string, grant: ExecutionGrant, value: T): void {
    if (!/^[\w-]{1,128}$/u.test(id) || this.#items.has(id)) throw new RequestError('Invalid or duplicate resource session.')
    if (this.#items.size >= 32) {
      const done = [...this.#items].find(([, entry]) => entry.expires)
      if (!done) throw new RequestError('Resource sessions are busy.', 'failed_precondition')
      clearTimeout(done[1].expires)
      this.#items.delete(done[0])
    }
    this.#items.set(id, { scope: scope(grant), full: grant.fullAccess, value })
  }

  get(id: string, grant: ExecutionGrant): T {
    const item = this.#items.get(id)
    if (!item || item.scope !== scope(grant) || (item.full && !grant.fullAccess)) throw new RequestError('Resource session unavailable.', 'failed_precondition')
    return item.value
  }

  finish(id: string, keep: boolean): void {
    if (!keep) { this.#items.delete(id); return }
    const item = this.#items.get(id)
    if (item) item.expires = setTimeout(() => this.#items.delete(id), 300000).unref()
  }
}

export class CommandSession implements ProcessObserver {
  readonly #started = performance.now()
  readonly #decoders = { stdout: new StringDecoder(), stderr: new StringDecoder() }
  readonly #output = { stdout: '', stderr: '' }
  readonly #truncated = { stdout: false, stderr: false }
  #stdin: Writable | null = null
  #stop: (() => void) | undefined
  #result: ProcessResult | undefined
  #writing = false

  constructor(readonly id: string, readonly interactive: boolean, readonly acknowledge: () => void) {}

  ready(stdin: Writable | null, stop: () => void): void {
    this.#stdin = stdin
    this.#stop = stop
    if (this.interactive) this.acknowledge()
  }

  output(stream: 'stdout' | 'stderr', chunk: Buffer, truncated: boolean): void {
    this.#output[stream] += this.#decoders[stream].write(chunk)
    this.#truncated[stream] ||= truncated
  }

  finish(result: ProcessResult): void {
    this.#stop = undefined
    this.#stdin = null
    this.#result = result
    this.#output.stdout = result.stdout
    this.#output.stderr = result.stderr
  }

  async control(request: RecordValue): Promise<RecordValue> {
    const cursor = typeof request.cursor === 'string' && request.cursor ? request.cursor : '0:0'
    const [out, err] = cursor.split(':').map(Number)
    if (!/^\d+:\d+$/u.test(cursor) || out === undefined || err === undefined || out > this.#output.stdout.length || err > this.#output.stderr.length) {
      throw new RequestError('Invalid output cursor.')
    }
    if (request.stop === true) {
      if (request.stdin || request.eof) throw new RequestError('Cannot send input while stopping.')
      this.#stop?.()
    } else if (request.stdin || request.eof) {
      const input = typeof request.stdin === 'string' ? request.stdin : ''
      if (Buffer.byteLength(input) > 65536) throw new RequestError('Input exceeds 64 KiB.')
      const stdin = this.#stdin
      if (!stdin?.writable || this.#writing) throw new RequestError('Session input is closed or busy.', 'failed_precondition')
      this.#writing = true
      try {
        if (input) await new Promise<void>((resolve, reject) => stdin.write(input, error => error ? reject(error) : resolve()))
        if (request.eof) stdin.end()
      } finally { this.#writing = false }
    }
    const result = this.#result
    return {
      session_id: this.id, running: !result, stdin_open: this.#stdin?.writable === true,
      cursor: `${this.#output.stdout.length}:${this.#output.stderr.length}`,
      stdout: this.#output.stdout.slice(out), stderr: this.#output.stderr.slice(err),
      stdout_truncated: this.#truncated.stdout, stderr_truncated: this.#truncated.stderr,
      duration_ms: Math.round(result?.durationMs ?? (performance.now() - this.#started)),
      exit_code: result?.exitCode ?? -1,
      signal: result?.timedOut ? 'TIMEOUT' : result?.cancelled ? 'CANCELLED' : result?.signal ?? ''
    }
  }
}
