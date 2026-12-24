import { spawn, type ChildProcess } from 'node:child_process'
import type { Writable } from 'node:stream'

const PROXY_ENV = ['ALL_PROXY', 'FTP_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'] as const
const BOOTSTRAP_ENV = new Set<string>([
  'COMSPEC', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'PATH', 'PATHEXT', 'SYSTEMROOT',
  'TEMP', 'TMP', 'TMPDIR', 'TZ', 'WINDIR',
  ...PROXY_ENV,
  ...PROXY_ENV.map((name) => name.toLowerCase())
])
const ALLOWED_ENV = new Set<string>([
  ...BOOTSTRAP_ENV,
  'APPDATA', 'CI', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'NODE_ENV',
  'USER', 'USERPROFILE', 'USERNAME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'
])

export interface ProcessObserver {
  readonly interactive: boolean
  ready(stdin: Writable | null, stop: () => void, pid: number): void
  output(stream: 'stdout' | 'stderr', chunk: Buffer): void
}

export interface ProcessResult {
  readonly exitCode: number
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly durationMs: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly totalTruncated: boolean
  readonly startError: string | null
}

export function runProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  outputLimitBytes: number,
  signal?: AbortSignal,
  environment: Readonly<Record<string, string>> = {},
  observer?: ProcessObserver,
  trustedEnvironment?: Readonly<Record<string, string>>
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    signal?.throwIfAborted()
    const started = performance.now()
    const baseEnv = processEnvironment(environment)
    const env = trustedEnvironment === undefined ? baseEnv : { ...baseEnv, ...trustedEnvironment }
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: [observer?.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let timedOut = false
    let cancelled = false
    let startError: string | null = null
    let termination: Promise<void> | undefined
    const closed = new Promise<void>((accept) => child.once('close', () => accept()))
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      if (observer) return observer.output(stream, chunk)
      const remaining = Math.max(0, outputLimitBytes - stdoutBytes - stderrBytes)
      const accepted = Math.min(remaining, chunk.byteLength)
      if (stream === 'stdout') {
        if (accepted > 0) stdout.push(chunk.subarray(0, accepted))
        stdoutBytes += accepted
        stdoutTruncated ||= accepted < chunk.byteLength
      } else {
        if (accepted > 0) stderr.push(chunk.subarray(0, accepted))
        stderrBytes += accepted
        stderrTruncated ||= accepted < chunk.byteLength
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => collect('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => collect('stderr', chunk))
    child.once('error', (error) => { startError = error.message })
    let timeout: NodeJS.Timeout | undefined
    const stop = (): void => { termination ??= terminateTree(child, closed) }
    const onAbort = (): void => {
      if (timedOut) return
      cancelled = true
      if (timeout !== undefined) clearTimeout(timeout)
      stop()
    }
    child.stdin?.on('error', () => child.stdin?.destroy())
    child.once('spawn', () => observer?.ready(child.stdin, onAbort, child.pid ?? 0))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    else {
      timeout = setTimeout(() => {
        if (cancelled) return
        timedOut = true
        stop()
      }, timeoutMs)
    }
    child.once('close', (code, closeSignal) => {
      void (async () => {
        if (timeout !== undefined) clearTimeout(timeout)
        signal?.removeEventListener('abort', onAbort)
        await termination
        resolve({
          exitCode: code ?? -1,
          signal: closeSignal,
          stdout: Buffer.concat(stdout, stdoutBytes).toString(),
          stderr: Buffer.concat(stderr, stderrBytes).toString(),
          timedOut,
          cancelled,
          durationMs: performance.now() - started,
          stdoutTruncated,
          stderrTruncated,
          totalTruncated: stdoutTruncated || stderrTruncated,
          startError
        })
      })()
    })
  })
}

export function processEnvironment(explicit: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const isWin = process.platform === 'win32'
  const selected = new Map<string, readonly [string, string]>()
  for (const [name, value] of Object.entries(process.env)) {
    const key = isWin ? name.toUpperCase() : name
    if (value !== undefined && BOOTSTRAP_ENV.has(key)) selected.set(key, [name, value])
  }
  for (const [name, value] of Object.entries(explicit)) {
    const key = isWin ? name.toUpperCase() : name
    if (ALLOWED_ENV.has(key)) selected.set(key, [name, value])
  }
  return Object.fromEntries(selected.values())
}

async function terminateTree(child: ChildProcess, closed: Promise<void>): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    await closed
    return
  }
  if (process.platform === 'win32') {
    await taskkill(child.pid)
    if (!await closesWithin(closed, 1000)) child.kill('SIGKILL')
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    if (!await closesWithin(closed, 1000)) {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
  }
  await closed
}

export function taskkill(pid: number): Promise<void> {
  return new Promise((accept) => {
    const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { env: processEnvironment(), windowsHide: true, shell: false, stdio: 'ignore' })
    killer.once('error', () => accept())
    killer.once('close', () => accept())
  })
}

async function closesWithin(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timeout: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((accept) => { timeout = setTimeout(() => accept(false), timeoutMs) })
    ])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}
