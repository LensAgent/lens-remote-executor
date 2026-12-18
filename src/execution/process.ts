import { spawn, type ChildProcess } from 'node:child_process'
import type { Writable } from 'node:stream'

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
  observer?: ProcessObserver
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    signal?.throwIfAborted()
    const started = performance.now()
    const child = spawn(command, args, {
      cwd,
      env: processEnvironment(environment),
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
      // Terminals own their unread data. Avoid creating another complete copy here.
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
    const stop = (): void => { termination ??= terminateTree(child, closed) }
    const onAbort = (): void => {
      cancelled = true
      stop()
    }
    // Writes report errors through their callbacks. A child may also close its input independently.
    child.stdin?.on('error', () => child.stdin?.destroy())
    child.once('spawn', () => observer?.ready(child.stdin, onAbort, child.pid ?? 0))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    const timeout = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    child.once('close', (code, closeSignal) => {
      void (async () => {
        clearTimeout(timeout)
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
  // Proxy settings are inherited, not just permitted. On a network whose egress runs through a
  // proxy, a command without them reaches nothing -- and the caller cannot supply what it does not
  // know. They describe how to reach the network, like PATH describes how to find a binary, so they
  // belong with the bootstrap set rather than the credentials the allowlist exists to keep out.
  //
  // A proxy URL can embed credentials. That is the one case where this leaks something to a
  // subprocess, and it is the deployment's choice: the value is already in the Executor's own
  // environment, readable by anything running as the same user.
  const proxy = ['ALL_PROXY', 'FTP_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
  const bootstrap = new Set([
    'COMSPEC', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'PATH', 'PATHEXT', 'SYSTEMROOT',
    'TEMP', 'TMP', 'TMPDIR', 'TZ', 'WINDIR',
    ...proxy,
    // Both spellings are honoured by curl, git and the Go and Python toolchains, and a process
    // reading only the lowercase form would otherwise miss an inherited setting.
    ...proxy.map((name) => name.toLowerCase())
  ])
  const allowed = new Set([...bootstrap, 'APPDATA', 'CI', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'NODE_ENV', 'USER', 'USERPROFILE', 'USERNAME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'])
  const normalize = (name: string): string => process.platform === 'win32' ? name.toUpperCase() : name
  const selected = new Map<string, readonly [string, string]>()
  for (const [name, value] of Object.entries(process.env)) {
    const key = normalize(name)
    if (value !== undefined && bootstrap.has(key)) selected.set(key, [name, value])
  }
  for (const [name, value] of Object.entries(explicit)) {
    const key = normalize(name)
    if (allowed.has(key)) selected.set(key, [name, value])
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
