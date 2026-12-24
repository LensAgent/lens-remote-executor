import { readFileSync } from 'node:fs'
import type { Writable } from 'node:stream'
import type { ExecutionGrant } from '../execution-grants.js'
import { errnoCode } from '../path-utils.js'
import { RequestError } from '../request-error.js'
import { TerminalLog } from './terminal-log.js'
import { dimensions, terminalInput } from './terminal-input.js'
import { runProcess } from './process.js'
import { startPty, type Exit } from './pty.js'

type Args = Readonly<Record<string, unknown>>
type Info = { launch_call_id: string; command: string; command_truncated: boolean; shell_executable_path: string
  cwd: string; execution_limit_ms: number; output_limit_bytes: number }
type State = 'running' | 'input' | 'ready' | 'idle' | 'exited'

const MAX_ACTIVE_TERMINALS = 64
const MAX_TOTAL_TERMINALS = 128
const RETIRED_DRAIN_MS = 30_000
const ABANDONED_EXITED_MS = 10 * 60_000

// A blocked read(0, ...) is stronger evidence than silence. procfs is optional,
// including on Linux. Never classify output punctuation as proof of a prompt.
function waitingForInput(pid: number): boolean {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) || pid <= 0) return false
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
  readonly #onExited: () => void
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

  constructor(readonly id: string, readonly details: Info, request: Args, onExited: () => void = () => undefined) {
    this.tty = request.tty === true
    this.interactive = this.tty || request.stdin_open === true
    this.#size = dimensions(request, true)
    this.#log = new TerminalLog(this.#size.columns, this.#size.rows, details.output_limit_bytes)
    this.#onExited = onExited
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
      this.#onExited()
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
      if (wait && !this.#result && request.revision === this.#revision && offset === this.#log.size && ((offset > 0 && !index) || index === this.#log.count)) {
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
        if (this.#pty) {
          try { this.#pty.resize(columns, rows) }
          catch (error) {
            if (error instanceof RequestError) throw error
            throw new RequestError('Terminal is closed.', 'failed_precondition')
          }
        }
        this.#log.resize(columns, rows)
        this.#size = { columns, rows }
        this.#activity()
      } else {
        if (!['input', 'paste', 'keys', 'mouse', 'interrupt', 'eof'].includes(String(request.action))) {
          throw new RequestError('Invalid terminal action.')
        }
        if (this.#pty) {
          try { this.#pty.interact(request) }
          catch (error) {
            if (error instanceof RequestError) throw error
            throw new RequestError('Terminal is closed.', 'failed_precondition')
          }
          this.#activity()
        } else if (request.action === 'interrupt') {
          if (process.platform === 'win32') throw new RequestError('Interrupt requires a PTY on Windows. Use kill for a pipe.', 'failed_precondition')
          if (this.#pid <= 0) throw new RequestError('Terminal is closed.', 'failed_precondition')
          try { process.kill(-this.#pid, 'SIGINT') }
          catch (error) {
            if (errnoCode(error) === 'ESRCH') throw new RequestError('Terminal is closed.', 'failed_precondition')
            throw error
          }
        } else {
          const stdin = this.#pipe
          if (!stdin?.writable) throw new RequestError('Terminal input is closed.', 'failed_precondition')
          if (request.action === 'mouse') throw new RequestError('Mouse input requires a PTY.')
          if (request.action === 'eof') { stdin.end(); this.#changed('running'); clearTimeout(this.#idle) }
          else {
            const data = terminalInput(request, false, false)
            this.#activity()
            await writeStdin(stdin, data, signal)
          }
        }
      }
      return this.status()
    } finally { this.#writing = false }
  }
}

function writeStdin(stdin: Writable, data: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error('RPC cancelled.'))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    stdin.write(data, error => {
      cleanup()
      if (!error) { resolve(); return }
      const code = errnoCode(error)
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END') {
        reject(new RequestError('Terminal input is closed.', 'failed_precondition'))
        return
      }
      reject(error)
    })
  })
}

interface ManagedTerminal {
  scope: string
  full: boolean
  terminal: Terminal
  retired?: NodeJS.Timeout | undefined
  abandoned?: NodeJS.Timeout | undefined
  owner: string
  scopeId: string
  scopeEpoch: number
}

export class TerminalManager {
  readonly #items = new Map<string, ManagedTerminal>()

  create(id: string, grant: ExecutionGrant, details: Info, request: Args): Terminal {
    if (!/^terminal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id) || this.#items.has(id)) {
      throw new RequestError('Invalid or duplicate terminal ID.')
    }
    if (this.#items.size >= MAX_TOTAL_TERMINALS) {
      throw new RequestError('Terminal capacity reached.', 'resource_exhausted')
    }
    let active = 0
    for (const item of this.#items.values()) if (!item.retired) active++
    if (active >= MAX_ACTIVE_TERMINALS) {
      throw new RequestError('Terminal capacity reached.', 'resource_exhausted')
    }
    const entry: ManagedTerminal = {
      scope: grant.terminalScopeKey,
      full: grant.fullAccess,
      terminal: undefined as unknown as Terminal,
      owner: grant.owner,
      scopeId: grant.scopeId,
      scopeEpoch: grant.scopeEpoch
    }
    const terminal = new Terminal(id, details, request, () => {
      if (entry.retired !== undefined || terminal.closed) return
      entry.abandoned = setTimeout(() => {
        terminal.close()
        this.forgetClosed(terminal)
      }, ABANDONED_EXITED_MS).unref()
    })
    entry.terminal = terminal
    this.#items.set(id, entry)
    return terminal
  }

  discard(terminal: Terminal): void {
    const item = this.#items.get(terminal.id)
    if (item?.terminal !== terminal) return
    clearTimeout(item.retired)
    clearTimeout(item.abandoned)
    terminal.close()
    this.#items.delete(terminal.id)
  }

  async control(id: string, grant: ExecutionGrant, request: Args, signal: AbortSignal) {
    const item = this.#items.get(id)
    if (!item || item.scope !== grant.terminalScopeKey || (item.full && !grant.fullAccess)) {
      throw new RequestError('Terminal unavailable.', 'failed_precondition')
    }
    item.abandoned?.refresh()
    const response = await item.terminal.control(request, signal)
    if (!item.retired && request.action === 'release') {
      clearTimeout(item.abandoned)
      item.abandoned = undefined
      // Fixed, non-renewable drain window so concurrent readers finish without allowing
      // callers to extend retired terminals past capacity limits indefinitely.
      item.retired = setTimeout(() => {
        item.terminal.close()
        this.forgetClosed(item.terminal)
      }, RETIRED_DRAIN_MS).unref()
    }
    return response
  }

  forgetClosed(terminal: Terminal) {
    const item = this.#items.get(terminal.id)
    if (terminal.closed && item?.terminal === terminal) {
      clearTimeout(item.retired)
      clearTimeout(item.abandoned)
      this.#items.delete(terminal.id)
    }
  }

  list(grant: ExecutionGrant) {
    const owner = grant.terminalScopeKey
    return [...this.#items.values()]
      .filter(item => !item.retired && item.scope === owner && (!item.full || grant.fullAccess))
      .map(item => item.terminal.describe())
  }

  // Revoking the launch grant's scope also retires any remaining spools.
  clear(owner?: string, scopeId?: string, epoch?: number): void {
    for (const [id, item] of this.#items) {
      if (owner !== undefined && item.owner !== owner) continue
      if (scopeId !== undefined && (item.scopeId !== scopeId || item.scopeEpoch >= Number(epoch))) continue
      clearTimeout(item.retired)
      clearTimeout(item.abandoned)
      item.terminal.close()
      this.#items.delete(id)
    }
  }
}
