import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { errnoCode, pathKey } from '../path-utils.js'
import { RequestError } from '../request-error.js'
import { processEnvironment } from './process.js'

type ShellKind = 'powershell' | 'windows-powershell' | 'bash' | 'sh' | 'custom'
export interface ShellPreset { readonly kind: ShellKind; readonly executable: string }

export interface ConfiguredShell {
  readonly executable: string
  readonly scriptArgs: readonly string[]
}

const SHELL_NAMES: readonly { readonly kind: ShellKind; readonly name: string }[] = process.platform === 'win32'
  ? [{ kind: 'powershell', name: 'pwsh.exe' }, { kind: 'windows-powershell', name: 'powershell.exe' }, { kind: 'bash', name: 'bash.exe' }]
  : [{ kind: 'powershell', name: 'pwsh' }, { kind: 'bash', name: 'bash' }, { kind: 'sh', name: 'sh' }]

function pathDirectories(): readonly string[] {
  const pathValue = Object.entries(processEnvironment()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
  return pathValue.split(delimiter).map(value => value.trim().replace(/^"(.*)"$/u, '$1')).filter(isAbsolute)
}

export async function loadShellConfig(path: string | undefined): Promise<readonly ConfiguredShell[]> {
  if (path === undefined) return []
  const config: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Shell configuration must contain a shells array with at most 32 entries.')
  }
  const rawShells = (config as Record<string, unknown>).shells
  if (!Array.isArray(rawShells) || rawShells.length > 32) {
    throw new Error('Shell configuration must contain a shells array with at most 32 entries.')
  }
  const shells: ConfiguredShell[] = []
  const seen = new Set<string>()
  for (const [index, rawEntry] of (rawShells as unknown[]).entries()) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error(`Invalid shells[${index}]: expected an absolute executable path and a string array scriptArgs.`)
    }
    const entry = rawEntry as Record<string, unknown>
    if (typeof entry.executable !== 'string'
      || !isAbsolute(entry.executable) || entry.executable.length > 4096 || entry.executable.includes('\0')
      || !Array.isArray(entry.scriptArgs)
      || !entry.scriptArgs.every((arg: unknown) => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new Error(`Invalid shells[${index}]: expected an absolute executable path and a string array scriptArgs.`)
    }
    const executable = join(await realpath(dirname(entry.executable)), basename(entry.executable))
    if (!(await stat(executable)).isFile() || (process.platform === 'win32' && !/\.(exe|com)$/iu.test(executable))) {
      throw new Error(`shells[${index}].executable must name an executable file.`)
    }
    await access(executable, constants.X_OK)
    const key = pathKey(executable)
    if (seen.has(key)) throw new Error(`Duplicate executable at shells[${index}].`)
    seen.add(key)
    shells.push({ executable, scriptArgs: entry.scriptArgs as string[] })
  }
  return shells
}

export async function discoverShells(signal: AbortSignal, configured: readonly ConfiguredShell[] = []): Promise<{ readonly shells: readonly ShellPreset[]; readonly truncated: boolean }> {
  const directories = pathDirectories()
  const shells: ShellPreset[] = configured.map(({ executable }) => ({ kind: 'custom', executable }))
  const seen = new Set(shells.map(shell => pathKey(shell.executable)))
  for (const directory of directories.slice(0, 256)) {
    for (const entry of SHELL_NAMES) {
      signal.throwIfAborted()
      try {
        const candidate = join(directory, entry.name)
        if (!(await stat(candidate)).isFile()) continue
        await access(candidate, constants.X_OK)
        // Keep the invocation name: sh and bash can point to the same binary.
        const executable = join(await realpath(directory), entry.name)
        signal.throwIfAborted()
        const identity = pathKey(executable)
        if (seen.has(identity)) continue
        seen.add(identity)
        shells.push({ kind: entry.kind, executable })
        if (shells.length > 32) return { shells: shells.slice(0, 32), truncated: true }
      } catch (error) {
        if (signal.aborted) signal.throwIfAborted()
        const code = errnoCode(error)
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
  }
  return { shells, truncated: directories.length > 256 }
}

/**
 * Targeted lookup for a chosen shell executable: validates custom entries immediately and short-circuits
 * PATH scanning as soon as the exact executable is confirmed, avoiding up to 768 syscalls per RunCommand.
 */
async function resolveDiscoveredShell(shellExecutablePath: string, signal: AbortSignal, configured: readonly ConfiguredShell[]): Promise<ShellPreset | undefined> {
  if (configured.length >= 32) return undefined
  const wantedBase = basename(shellExecutablePath)
  if (!SHELL_NAMES.some(entry => pathKey(entry.name) === pathKey(wantedBase))) return undefined
  const seen = new Set(configured.map(shell => pathKey(shell.executable)))
  let count = configured.length
  for (const directory of pathDirectories().slice(0, 256)) {
    for (const entry of SHELL_NAMES) {
      signal.throwIfAborted()
      try {
        const candidate = join(directory, entry.name)
        if (!(await stat(candidate)).isFile()) continue
        await access(candidate, constants.X_OK)
        const executable = join(await realpath(directory), entry.name)
        signal.throwIfAborted()
        const identity = pathKey(executable)
        if (seen.has(identity)) continue
        seen.add(identity)
        count++
        if (count > 32) return undefined
        if (executable === shellExecutablePath) return { kind: entry.kind, executable }
      } catch (error) {
        if (signal.aborted) signal.throwIfAborted()
        const code = errnoCode(error)
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
  }
  return undefined
}

export async function shellInvocation(shellExecutablePath: string, script: string, signal: AbortSignal, configured: readonly ConfiguredShell[] = [], interactive = false): Promise<{ readonly command: string; readonly args: readonly string[] }> {
  const custom = configured.find(shell => shell.executable === shellExecutablePath)
  if (custom) return { command: custom.executable, args: [...custom.scriptArgs, script] }
  const selected = await resolveDiscoveredShell(shellExecutablePath, signal, configured)
  if (selected === undefined) throw new RequestError('The selected Shell is no longer available.', 'not_found')
  const flags = selected.kind === 'powershell' || selected.kind === 'windows-powershell'
    ? ['-NoLogo', '-NoProfile', ...(interactive ? [] : ['-NonInteractive']), '-Command']
    : selected.kind === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-c']
  return { command: selected.executable, args: [...flags, script] }
}
