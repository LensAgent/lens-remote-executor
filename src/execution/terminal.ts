import { readFileSync } from 'node:fs'
import type { Writable } from 'node:stream'
import type { ExecutionGrant } from '../execution-grants.js'
import { RequestError } from '../request-error.js'
import { TerminalLog } from './terminal-log.js'
import { dimensions, terminalInput } from './terminal-input.js'
import { runProcess } from './process.js'
import { startPty, type Exit } from './pty.js'

type Args = Readonly<Record<string, unknown>>
type Info = { launch_call_id: string; command: string; command_truncated: boolean; shell_executable_path: string
  cwd: string; execution_limit_ms: number; output_limit_bytes: number }
type State = 'running' | 'input' | 'ready' | 'idle' | 'exited'

function scope(grant: ExecutionGrant): string {
  return JSON.stringify([grant.owner, grant.ownerEpoch, grant.scopeId, grant.scopeEpoch,
    grant.projectId, grant.taskId, grant.agentId, grant.workspaceId, grant.roots])
}

// A blocked read(0, ...) is stronger evidence than silence. procfs is optional,
// including on Linux. Never classify output punctuation as proof of a prompt.
function waitingForInput(pid: number): boolean {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return false
  try {
    const path = '/proc/' + String(pid)
    const stat = readFileSync(path + '/stat', 'utf8')
    const foreground = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[5])
    const candidate = foreground > 0 ? foreground : pid
    const [syscall, fd] = readFileSync('/proc/' + String(candidate) + '/syscall', 'utf8').split(' ')
    return syscall === (process.arch === 'arm64' ? '63' : '0') && Number(fd) === 0
  } catch { return false }
}

export class Terminal {
  readonly #started = performance.now()
  readonly #startedAt = new Date().toISOString()
  readonly #waiters = new Set<() => void>()
  readonly #ready = Promise.withResolvers<undefined>()
  readonly #log: TerminalLog
  readonly interactive: boolean
  readonly tty: boolean
  #size: ReturnType<typeof dimensions>
  #state: State = 'running'
  #revision = 1
  #pid = 0
  #idle: NodeJS.Timeout | undefined
  #pipe: Writable | null = null
  #pty: ReturnType<typeof startPty> | undefined
  #stop: (() => void) | undefined
  #result: Exit | undefined
  #writing = false
  #failed = false
  #closed = false

  constructor(readonly id: string, readonly details: Info, request: Args) {
    this.tty = request.tty === true
    this.interactive = this.tty || request.stdin_open === true
    this.#size = dimensions(request, true)
    this.#log = new TerminalLog(this.#size.columns, this.#size.rows, details.output_limit_bytes)
  }

  async run(executable: string, args: readonly string[], cwd: string, env: Record<string, string>, signal: AbortSignal): Promise<void> {
    const { execution_limit_ms: timeout, output_limit_bytes: limit } = this.details
    try {
      if (this.tty) {
        this.#pty = startPty(executable, args, cwd, env, this.#size.columns, this.#size.rows, timeout, signal,
          data => this.output('pty', data), ready => {
            if (this.#result) return
            if (ready) { clearTimeout(this.#idle); this.#changed('ready') }
            else this.#activity()
          })
        this.ready(null, this.#pty.cancel, this.#pty.pid)
        this.#result = await this.#pty.completed
        this.#pty = undefined
      } else {
        this.#result = await runProcess(executable, args, cwd, timeout, limit, signal, env, this)
      }
      if (this.#result.startError !== null) throw new Error('Spawn failed.')
      this.#stop = undefined
      this.#pipe = null
      clearTimeout(this.#idle)
      this.#changed('exited')
    } catch {
      this.#ready.reject(new RequestError('Could not start the selected Shell.', 'failed_precondition'))
      this.close()
    }
  }

  async started() {
    await this.#ready.promise
    return this.status()
  }

  ready(stdin: Writable | null, stop: () => void, pid: number): void {
    this.#pipe = stdin
    this.#stop = stop
    this.#pid = pid
    this.#activity()
    this.#ready.resolve(undefined)
  }

  #changed(state: State): void {
    this.#state = state
    this.#revision++
    for (const wake of this.#waiters) wake()
  }

  #activity(): void {
    this.#changed('running')
    clearTimeout(this.#idle)
    if (!this.#pty && !this.#pipe?.writable) return
    this.#idle = setTimeout(() => {
      this.#changed(waitingForInput(this.#pid) ? 'input' : 'idle')
    }, 500).unref()
  }

  output(source: 'stdout' | 'stderr' | 'pty', chunk: Buffer): void {
    if (this.#failed || this.#closed) return
    try {
      this.#log.append(source, chunk)
      this.#activity()
    } catch {
      this.#failed = true
      this.#stop?.()
    }
  }

  #wait(signal: AbortSignal, ms: number) {
    signal.throwIfAborted()
    return new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer)
        this.#waiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.#waiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }

  get closed(): boolean { return this.#closed }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#idle)
    this.#stop?.()
    for (const wake of this.#waiters) wake()
    this.#log.close()
  }

  status() {
    const result = this.#result
    return { terminal_id: this.id, launch_call_id: this.details.launch_call_id, state: this.#state, running: !result,
      tty: this.tty, stdin_open: !!this.#pty || this.#pipe?.writable === true, ...this.#size,
      revision: this.#revision, total_bytes: this.#log.size, unread_bytes: this.#log.unreadBytes,
      unread_offset: this.#log.unreadOffset, over_limit: this.#log.overLimit,
      duration_ms: Math.round(result?.durationMs ?? (performance.now() - this.#started)),
      exit_code: result?.exitCode ?? -1, signal: this.#failed ? 'SPOOL_FAILED'
        : result?.timedOut ? 'TIMEOUT' : result?.cancelled ? 'CANCELLED' : result?.signal ?? '' }
  }

  describe() {
    return { ...this.details, ...this.status(), started_at: this.#startedAt }
  }

  async control(request: Args, signal: AbortSignal): Promise<Args> {
    if (request.action === 'read') {
      const wait = Number(request.wait_ms ?? 0)
      if (!Number.isSafeInteger(wait) || wait < 0 || wait > 30000) throw new RequestError('Invalid terminal wait.')
      const offset = Number(request.offset ?? 0), index = Number(request.event_index ?? 0)
      if (wait && !this.#result && request.revision === this.#revision && offset === this.#log.size && (!index || index === this.#log.count)) {
        await this.#wait(signal, wait)
        signal.throwIfAborted()
      }
      if (this.#closed) throw new RequestError('Terminal unavailable.', 'failed_precondition')
      const page = this.#log.page(offset, index)
      return { ...this.status(), ...page, ...(this.#result && !page.has_more ? { read_ranges: this.#log.readRanges } : {}) }
    }
    if (request.action === 'ack') {
      this.#log.acknowledge(Number(request.offset ?? 0), Number(request.end_offset))
      return this.status()
    }
    if (request.action === 'release') {
      if (!this.#result || request.end_offset !== this.#log.size) throw new RequestError('Terminal archive is incomplete.', 'failed_precondition')
      return this.status()
    }
    if (this.#result || !this.#stop) throw new RequestError('Terminal is closed or starting.', 'failed_precondition')
    if (request.action === 'kill') { this.#stop(); return this.status() }
    if (this.#writing) throw new RequestError('Terminal input is busy.', 'failed_precondition')
    this.#writing = true
    try {
      if (request.action === 'resize') {
        const { columns, rows } = dimensions(request)
        this.#pty?.resize(columns, rows)
        this.#log.resize(columns, rows)
        this.#size = { columns, rows }
        this.#activity()
      } else {
        if (!['input', 'paste', 'keys', 'mouse', 'interrupt', 'eof'].includes(String(request.action))) {
          throw new RequestError('Invalid terminal action.')
        }
        if (this.#pty) {
          this.#pty.interact(request)
          this.#activity()
        } else if (request.action === 'interrupt') {
          if (process.platform === 'win32') throw new RequestError('Interrupt requires a PTY on Windows. Use kill for a pipe.', 'failed_precondition')
          process.kill(-this.#pid, 'SIGINT')
        } else {
          const stdin = this.#pipe
          if (!stdin?.writable) throw new RequestError('Terminal input is closed.', 'failed_precondition')
          if (request.action === 'mouse') throw new RequestError('Mouse input requires a PTY.')
          if (request.action === 'eof') { stdin.end(); this.#changed('running'); clearTimeout(this.#idle) }
          else {
            const data = terminalInput(request, false, false)
            this.#activity()
            await new Promise<void>((resolve, reject) => stdin.write(data, error => error ? reject(error) : resolve()))
          }
        }
      }
      return this.status()
    } finally { this.#writing = false }
  }
}

export class TerminalManager {
  readonly #items = new Map<string, {
    scope: string; full: boolean; terminal: Terminal; retired?: NodeJS.Timeout
    owner: string; scopeId: string; scopeEpoch: number
  }>()

  create(id: string, grant: ExecutionGrant, details: Info, request: Args): Terminal {
    if (!/^terminal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id) || this.#items.has(id)) throw new RequestError('Invalid or duplicate terminal ID.')
    if ([...this.#items.values()].filter(item => !item.retired).length >= 64) throw new RequestError('Terminal capacity reached.', 'resource_exhausted')
    const terminal = new Terminal(id, details, request)
    this.#items.set(id, { scope: scope(grant), full: grant.fullAccess, terminal,
      owner: grant.owner, scopeId: grant.scopeId, scopeEpoch: grant.scopeEpoch })
    return terminal
  }

  async control(id: string, grant: ExecutionGrant, request: Args, signal: AbortSignal) {
    const item = this.#items.get(id)
    if (!item || item.scope !== scope(grant) || (item.full && !grant.fullAccess)) {
      throw new RequestError('Terminal unavailable.', 'failed_precondition')
    }
    const response = await item.terminal.control(request, signal)
    if (!item.retired && request.action === 'release') {
      // Stop advertising an archived terminal immediately, allowing already
      // dispatched concurrent readers a final RPC deadline to finish.
      item.retired = setTimeout(() => {
        item.terminal.close()
        this.forgetClosed(item.terminal)
      }, 30000).unref()
    } else item.retired?.refresh()
    return response
  }

  forgetClosed(terminal: Terminal) {
    if (terminal.closed && this.#items.get(terminal.id)?.terminal === terminal) this.#items.delete(terminal.id)
  }

  list(grant: ExecutionGrant) {
    const owner = scope(grant)
    return [...this.#items.values()].filter(item => !item.retired && item.scope === owner && (!item.full || grant.fullAccess)).map(item => item.terminal.describe())
  }

  // No future grant can drain a revoked scope. Release its spools even if
  // the process already exited before revocation.
  clear(owner?: string, scopeId?: string, epoch?: number): void {
    for (const [id, item] of this.#items) {
      if (owner !== undefined && item.owner !== owner) continue
      if (scopeId !== undefined && (item.scopeId !== scopeId || item.scopeEpoch >= Number(epoch))) continue
      clearTimeout(item.retired)
      item.terminal.close()
      this.#items.delete(id)
    }
  }
}
