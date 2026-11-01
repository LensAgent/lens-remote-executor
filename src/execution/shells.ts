import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { RequestError } from '../request-error.js'
import { processEnvironment } from './process.js'

type ShellKind = 'powershell' | 'windows-powershell' | 'bash' | 'sh'
export interface ShellPreset { readonly id: string; readonly kind: ShellKind; readonly executable: string }

export async function discoverShells(signal: AbortSignal): Promise<{ readonly shells: readonly ShellPreset[]; readonly truncated: boolean }> {
  const pathValue = Object.entries(processEnvironment()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
  const directories = pathValue.split(delimiter).map(value => value.trim().replace(/^"(.*)"$/u, '$1')).filter(isAbsolute)
  const names: readonly { readonly kind: ShellKind; readonly name: string }[] = process.platform === 'win32'
    ? [{ kind: 'powershell', name: 'pwsh.exe' }, { kind: 'windows-powershell', name: 'powershell.exe' }, { kind: 'bash', name: 'bash.exe' }]
    : [{ kind: 'powershell', name: 'pwsh' }, { kind: 'bash', name: 'bash' }, { kind: 'sh', name: 'sh' }]
  const shells: ShellPreset[] = []
  const seen = new Set<string>()
  for (const directory of directories.slice(0, 256)) {
    for (const entry of names) {
      signal.throwIfAborted()
      try {
        const candidate = join(directory, entry.name)
        if (!(await stat(candidate)).isFile()) continue
        await access(candidate, constants.X_OK)
        const executable = await realpath(candidate)
        signal.throwIfAborted()
        const identity = `${entry.kind}:${process.platform === 'win32' ? executable.toLowerCase() : executable}`
        if (seen.has(identity)) continue
        seen.add(identity)
        const id = `${entry.kind}:${createHash('sha256').update(identity).digest('hex').slice(0, 20)}`
        shells.push({ id, kind: entry.kind, executable })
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

export async function shellInvocation(id: string, script: string, signal: AbortSignal): Promise<{ readonly command: string; readonly args: readonly string[] }> {
  const selected = (await discoverShells(signal)).shells.find(shell => shell.id === id)
  if (selected === undefined) throw new RequestError('The selected Shell is no longer available.', 'not_found')
  const flags = selected.kind === 'powershell' || selected.kind === 'windows-powershell'
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']
    : selected.kind === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-c']
  return { command: selected.executable, args: [...flags, script] }
}
