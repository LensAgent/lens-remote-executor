import { constants } from 'node:os'
import xterm from '@xterm/headless'
import { spawn } from 'node-pty'
import { RequestError } from '../request-error.js'
import { processEnvironment, taskkill } from './process.js'
import { terminalInput, terminalMouse } from './terminal-input.js'

export interface Exit {
  exitCode: number
  signal: string | null
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  startError: string | null
}

// Parse the same bytes as Core, with no scrollback. Only the live backend may
// answer terminal queries or translate input using the application's modes.
export function startPty(executable: string, args: readonly string[], cwd: string,
  env: Record<string, string>, columns: number, rows: number, timeout: number, signal: AbortSignal,
  onOutput: (chunk: Buffer) => void, onPrompt: (ready: boolean) => void) {
  signal.throwIfAborted()
  const started = performance.now()
  const child = spawn(executable, [...args], {
    name: 'xterm-256color', cwd, cols: columns, rows, encoding: null,
    env: { ...processEnvironment(env), TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  })
  const screen = new xterm.Terminal({ cols: columns, rows, scrollback: 0, allowProposedApi: true })
  let sgr = false, cancelled = false, timedOut = false, stopping = false, closed = false
  const completion = Promise.withResolvers<Exit>()
  for (const final of ['h', 'l']) {
    screen.parser.registerCsiHandler({ prefix: '?', final }, params => {
      if (params.includes(1006)) sgr = final === 'h'
      return false
    })
  }
  for (const osc of [133, 633]) screen.parser.registerOscHandler(osc, payload => {
    if (/^[AB](?:;|$)/u.test(payload)) onPrompt(true)
    if (/^C(?:;|$)/u.test(payload)) onPrompt(false)
    return false
  })
  screen.onData(data => { if (!closed) child.write(data) })
  child.onData(data => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
    onOutput(chunk)
    // Backpressure keeps the terminal parser's asynchronous write queue bounded.
    child.pause()
    screen.write(chunk, () => { if (!closed) child.resume() })
  })
  function stop() {
    if (closed || stopping) return
    stopping = true
    if (process.platform === 'win32') {
      void taskkill(child.pid).finally(() => {
        if (!closed) {
          try { child.kill() } catch { /* already exited */ }
        }
      })
    } else {
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* already exited */ } }
    }
  }
  let timer: NodeJS.Timeout | undefined
  function cancel() {
    if (closed || timedOut || cancelled) return
    cancelled = true
    if (timer !== undefined) clearTimeout(timer)
    stop()
  }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  else {
    timer = setTimeout(() => {
      if (closed || cancelled || timedOut) return
      timedOut = true
      stop()
    }, timeout)
  }
  child.onExit(result => {
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    try {
      // node-pty 1.1 leaves the Windows drain worker alive on natural exit.
      // Calling kill() here would also send task termination to a recycled PID.
      if (process.platform === 'win32') {
        const agent = (child as unknown as { _agent?: { _conoutSocketWorker?: { dispose(): void }; inSocket?: { destroy(): void } } })._agent
        agent?._conoutSocketWorker?.dispose()
        agent?.inSocket?.destroy()
      }
    } catch {
      /* Ignore backend teardown differences across node-pty builds. */
    } finally {
      try { screen.dispose() } catch { /* ignore */ }
      const name = result.signal ? Object.entries(constants.signals).find(([, code]) => code === result.signal)?.[0] : undefined
      completion.resolve({
        exitCode: result.exitCode,
        signal: name ?? null,
        durationMs: performance.now() - started,
        cancelled,
        timedOut,
        startError: null
      })
    }
  })
  return {
    pid: child.pid, completed: completion.promise, cancel,
    resize(width: number, height: number) {
      child.resize(width, height)
      screen.resize(width, height)
    },
    interact(request: Readonly<Record<string, unknown>>) {
      switch (request.action) {
        case 'eof': child.write(process.platform === 'win32' ? '\x1a\r' : '\x04'); break
        case 'interrupt': child.write('\x03'); break
        case 'mouse':
          if (screen.modes.mouseTrackingMode === 'none') throw new RequestError('Mouse tracking is not active.', 'failed_precondition')
          child.write(terminalMouse(request.mouse, screen.cols, screen.rows, sgr))
          break
        default: child.write(terminalInput(request, screen.modes.applicationCursorKeysMode, screen.modes.bracketedPasteMode))
      }
    }
  }
}
