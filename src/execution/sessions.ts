import type { Writable } from 'node:stream'
import { checkTerminalInput, commandPageBytes } from './limits.js'
import type { ExecutionGrant } from '../execution-grants.js'
import { RequestError } from '../request-error.js'
import type { ProcessObserver, ProcessResult } from './process.js'

type RecordValue = Readonly<Record<string, unknown>>

// A resource can outlive a Call, but never changes its principal, execution scope or Workspace.
function scope(grant: ExecutionGrant): string {
  return JSON.stringify([grant.owner, grant.ownerEpoch, grant.scopeId, grant.scopeEpoch,
    grant.projectId, grant.taskId, grant.agentId, grant.workspaceId, grant.roots])
}

export class ResourceSessions<T> {
  readonly #items = new Map<string, { scope: string; full: boolean; value: T; expires?: NodeJS.Timeout }>()

  add(id: string, grant: ExecutionGrant, value: T): void {
    if (!/^[\w-]{1,128}$/u.test(id) || this.#items.has(id)) throw new RequestError('Invalid or duplicate resource session.')
    if (this.#items.size >= 64) {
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

  list(grant: ExecutionGrant): readonly T[] {
    const owner = scope(grant)
    return [...this.#items.values()].filter(item => item.scope === owner && (!item.full || grant.fullAccess)).map(item => item.value)
  }

  finish(id: string, keep: boolean): void {
    if (!keep) { this.#items.delete(id); return }
    const item = this.#items.get(id)
    if (item) item.expires = setTimeout(() => this.#items.delete(id), 300000).unref()
  }
}

// Cursors count bytes since launch. Fixed-size blocks bound metadata even for
// commands writing one byte at a time. Only an acknowledged prefix is freed.
const blockSize = 64 * 1024
class OutputStream {
  readonly #blocks = new Map<number, Buffer>()
  start = 0
  end = 0
  truncated = false

  append(chunk: Buffer, remaining: number): void {
    const size = Math.min(remaining, chunk.length)
    this.truncated ||= size < chunk.length
    for (let offset = 0; offset < size;) {
      const index = Math.floor(this.end / blockSize)
      const block = this.#blocks.get(index) ?? Buffer.allocUnsafe(blockSize)
      this.#blocks.set(index, block)
      const copied = chunk.copy(block, this.end % blockSize, offset, size)
      this.end += copied
      offset += copied
    }
  }

  acknowledge(offset: number): void {
    for (let i = Math.floor(this.start / blockSize); i < Math.floor(offset / blockSize); i++) this.#blocks.delete(i)
    this.start = Math.max(this.start, offset)
  }

  read(cursor: number, size: number, running: boolean) {
    const offset = Math.max(cursor, this.start)
    const data = Buffer.allocUnsafe(Math.min(this.end - offset, size))
    let length = 0
    while (length < data.length) {
      const position = offset + length
      const block = this.#blocks.get(Math.floor(position / blockSize))
      if (!block) throw new Error('Missing command output block.')
      length += block.copy(data, length, position % blockSize)
    }
    const more = offset + length < this.end
    // Hold an incomplete UTF-8 sequence for the next page or process write.
    if (more || (running && !this.truncated)) {
      let i = length - 1
      while (i >= 0 && i >= length - 3 && ((data[i] ?? 0) & 0xc0) === 0x80) i--
      const lead = data[i] ?? 0
      const bytes = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
      if (i >= 0 && i + bytes > length) length = i
    }
    return { text: data.toString('utf8', 0, length), next: offset + length, more, expired: cursor < this.start }
  }
}

export class CommandSession implements ProcessObserver {
  readonly #started = performance.now()
  readonly #startedAt = new Date().toISOString()
  readonly #output = { stdout: new OutputStream(), stderr: new OutputStream() }
  #stdin: Writable | null = null
  #stop: (() => void) | undefined
  #result: ProcessResult | undefined
  #writing = false

  constructor(readonly id: string, readonly interactive: boolean,
    readonly details: RecordValue & { output_limit_bytes: number }, readonly acknowledge: () => void) {}

  ready(stdin: Writable | null, stop: () => void): void {
    this.#stdin = stdin
    this.#stop = stop
    if (this.interactive) this.acknowledge()
  }

  get unreadBytes(): number {
    const { stdout, stderr } = this.#output
    return stdout.end - stdout.start + stderr.end - stderr.start
  }

  output(stream: 'stdout' | 'stderr', chunk: Buffer): void {
    this.#output[stream].append(chunk, this.details.output_limit_bytes - this.unreadBytes)
  }

  finish(result: ProcessResult): void {
    this.#stop = undefined
    this.#stdin = null
    this.#result = result
  }

  describe(): RecordValue {
    const { stdout, stderr } = this.#output
    return { ...this.details, ...this.#status(), interactive: this.interactive, started_at: this.#startedAt,
      cursor: `${stdout.start}:${stderr.start}`, unread_bytes: this.unreadBytes }
  }

  async control(request: RecordValue): Promise<RecordValue> {
    const { stdout, stderr } = this.#output
    const cursor = typeof request.cursor === 'string' && request.cursor ? request.cursor : `${stdout.start}:${stderr.start}`
    const [out, err] = cursor.split(':').map(Number)
    if (!/^\d+:\d+$/u.test(cursor) || out === undefined || err === undefined || out > stdout.end || err > stderr.end) {
      throw new RequestError('Invalid output cursor.')
    }
    const input = typeof request.stdin === 'string' ? request.stdin : ''
    checkTerminalInput(input)
    if (request.acknowledge === true) {
      stdout.acknowledge(out)
      stderr.acknowledge(err)
    }
    if (request.stop === true) {
      if (request.stdin || request.eof) throw new RequestError('Cannot send input while stopping.')
      this.#stop?.()
    } else if (request.stdin || request.eof) {
      const stdin = this.#stdin
      if (!stdin?.writable || this.#writing) throw new RequestError('Session input is closed or busy.', 'failed_precondition')
      this.#writing = true
      try {
        if (input) await new Promise<void>((resolve, reject) => stdin.write(input, error => error ? reject(error) : resolve()))
        if (request.eof) stdin.end()
      } finally { this.#writing = false }
    }
    const errorBudget = Math.min(commandPageBytes / 2, stderr.end - err)
    const output = stdout.read(out, commandPageBytes - errorBudget, !this.#result)
    const error = stderr.read(err, commandPageBytes - (output.next - Math.max(out, stdout.start)), !this.#result)
    return { ...this.#status(), cursor: `${output.next}:${error.next}`,
      stdout: output.text, stderr: error.text, has_more: output.more || error.more, cursor_expired: output.expired || error.expired }
  }

  #status(): RecordValue {
    const result = this.#result
    return {
      session_id: this.id, running: !result, stdin_open: this.#stdin?.writable === true,
      stdout_truncated: this.#output.stdout.truncated, stderr_truncated: this.#output.stderr.truncated,
      duration_ms: Math.round(result?.durationMs ?? (performance.now() - this.#started)),
      exit_code: result?.exitCode ?? -1,
      signal: result?.timedOut ? 'TIMEOUT' : result?.cancelled ? 'CANCELLED' : result?.signal ?? ''
    }
  }
}
