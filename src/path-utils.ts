import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { RequestError } from './request-error.js'

export interface ProtectedResource {
  readonly path: string
  readonly kind: 'file' | 'directory' | 'file_family'
}

/** Case-fold paths on case-insensitive OSes so lock keys and boundary checks agree across spellings. */
export function pathKey(path: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path
}

export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function isMissing(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT'
}

export function isSqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false
  const primary = error.errcode & 0xff
  return primary === 5 || primary === 6
}

export function containsDirectory(root: string, target: string): boolean {
  const value = relative(pathKey(root), pathKey(target))
  return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`))
}

const WINDOWS_RESERVED_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu

export function isUncPath(value: string): boolean {
  return process.platform === 'win32' && /^[/\\]{2}/u.test(value)
}

/**
 * Reject malformed or OS-quirk caller paths before touching the filesystem:
 * - NUL bytes on all platforms
 * - Windows device namespaces (`\\.\`, `\\?\`, bare `\\.`/`\\?`), untrusted UNC paths (including mixed slashes),
 *   drive-relative paths (`C:`, `C:foo`), Alternate Data Streams (`foo:ads`),
 *   trailing dots/spaces on segments, and reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0-9`/`LPT0-9`).
 */
export function validateCallerPath(value: string, allowUnc = false): void {
  if (value.includes('\0')) throw new RequestError('Path must not contain NUL bytes.')
  if (process.platform !== 'win32') return
  if (/^[/\\]{2}[?.](?:[/\\]|$)/u.test(value)) throw new RequestError('Device paths are not permitted.')
  if (!allowUnc && isUncPath(value)) throw new RequestError('UNC paths are not permitted without full access.', 'permission_denied')
  if (/^[A-Za-z]:(?![/\\])/u.test(value)) throw new RequestError('Drive-relative paths are not permitted.')
  const afterDrive = /^[A-Za-z]:/u.test(value) ? value.slice(2) : value
  if (afterDrive.includes(':')) throw new RequestError('Alternate data streams are not permitted.', 'permission_denied')
  for (const segment of afterDrive.split(/[/\\]/u)) {
    if (segment === '' || segment === '.' || segment === '..') continue
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw new RequestError('Path segments must not end with a dot or space.')
    }
    if (WINDOWS_RESERVED_DEVICE.test(segment)) {
      throw new RequestError('Reserved Windows device names are not permitted.')
    }
  }
}

export function isProtectedPath(resources: readonly ProtectedResource[], target: string): boolean {
  const normalizedTarget = resolve(target)
  return resources.some(resource => {
    const resourcePath = resolve(resource.path)
    if (containsDirectory(resourcePath, normalizedTarget)) return true
    if (resource.kind !== 'file_family') return false
    // Guard both the file family member itself (`core.db.bak`) and any nested path under it (`core.db.tmp/nested`)
    // so callers cannot squat a rotated sibling filename as a directory.
    const familyDirKey = pathKey(dirname(resourcePath))
    const familyPrefix = `${pathKey(basename(resourcePath))}.`
    let current = normalizedTarget
    for (;;) {
      const parent = dirname(current)
      if (pathKey(parent) === familyDirKey && pathKey(basename(current)).startsWith(familyPrefix)) return true
      if (parent === current) return false
      current = parent
    }
  })
}
