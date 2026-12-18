import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { RequestError } from '../request-error.js'
import { processEnvironment } from './process.js'

type ShellKind = 'powershell' | 'windows-powershell' | 'bash' | 'sh' | 'custom'
export interface ShellPreset { readonly kind: ShellKind; readonly executable: string }

interface ConfiguredShell {
  readonly executable: string
  readonly scriptArgs: readonly string[]
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export async function loadShellConfig(path: string | undefined): Promise<readonly ConfiguredShell[]> {
  if (path === undefined) return []
  const config: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!config || typeof config !== 'object' || !('shells' in config) || !Array.isArray(config.shells) || config.shells.length > 32) {
    throw new Error('Shell configuration must contain a shells array with at most 32 entries.')
  }
  const shells: ConfiguredShell[] = []
  const seen = new Set<string>()
  for (const [index, entry] of (config.shells as unknown[]).entries()) {
    if (!entry || typeof entry !== 'object' || !('executable' in entry) || typeof entry.executable !== 'string'
      || !isAbsolute(entry.executable) || entry.executable.length > 4096 || entry.executable.includes('\0')
      || !('scriptArgs' in entry) || !Array.isArray(entry.scriptArgs)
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
  const pathValue = Object.entries(processEnvironment()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
  const directories = pathValue.split(delimiter).map(value => value.trim().replace(/^"(.*)"$/u, '$1')).filter(isAbsolute)
  const names: readonly { readonly kind: ShellKind; readonly name: string }[] = process.platform === 'win32'
    ? [{ kind: 'powershell', name: 'pwsh.exe' }, { kind: 'windows-powershell', name: 'powershell.exe' }, { kind: 'bash', name: 'bash.exe' }]
    : [{ kind: 'powershell', name: 'pwsh' }, { kind: 'bash', name: 'bash' }, { kind: 'sh', name: 'sh' }]
  const shells: ShellPreset[] = configured.map(({ executable }) => ({ kind: 'custom', executable }))
  const seen = new Set(shells.map(shell => pathKey(shell.executable)))
  for (const directory of directories.slice(0, 256)) {
    for (const entry of names) {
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
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
  }
  return { shells, truncated: directories.length > 256 }
}

export async function shellInvocation(shellExecutablePath: string, script: string, signal: AbortSignal, configured: readonly ConfiguredShell[] = [], interactive = false): Promise<{ readonly command: string; readonly args: readonly string[] }> {
  const custom = configured.find(shell => shell.executable === shellExecutablePath)
  if (custom) return { command: custom.executable, args: [...custom.scriptArgs, script] }
  const selected = (await discoverShells(signal, configured)).shells.find(shell => shell.executable === shellExecutablePath)
  if (selected === undefined) throw new RequestError('The selected Shell is no longer available.', 'not_found')
  const flags = selected.kind === 'powershell' || selected.kind === 'windows-powershell'
    ? ['-NoLogo', '-NoProfile', ...(interactive ? [] : ['-NonInteractive']), '-Command']
    : selected.kind === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-c']
  return { command: selected.executable, args: [...flags, script] }
}
