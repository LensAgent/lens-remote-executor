import { RequestError, requestPathFailure } from './request-error.js'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'
import { containsDirectory, DirectoryPolicyError, requireDirectoryPermissions, type DirectoryGrant, type DirectoryPermission } from './directory-policy.js'
import { checkTextSize, contextualPatch, fileError, literalEdits, type FileEdit } from './file-edits.js'

export interface FileEntry {
  readonly name: string
  readonly isDirectory: boolean
}

export class ResourceBoundaryError extends Error {
  readonly reasonCode = 'RESOURCE_OUTSIDE_WORKSPACE'
}

export interface WalkedFile {
  readonly absolutePath: string
  readonly relativePath: string
}

export type IgnoreStatus = 'applied' | 'not_applicable' | 'explicit_file' | 'disabled'
interface IgnoreLayer { readonly directory: string; readonly matcher: ReturnType<typeof ignore> }
interface WalkOptions {
  readonly respectIgnore?: boolean
  readonly signal?: AbortSignal
  readonly onIgnoreStatus?: (status: IgnoreStatus) => void
  readonly onIgnoredPath?: () => void
}

export interface PlannedChange {
  readonly path: string
  readonly root: string
  // null when the file does not exist yet.
  readonly before: Buffer | null
  readonly after: Buffer
  readonly unitsApplied: number
}

export interface ProtectedResource { readonly path: string; readonly kind: 'file' | 'directory' | 'file_family' }

/** Keep both configured names and canonical targets, including not-yet-created control files. */
export async function resolveProtectedResources(resources: readonly ProtectedResource[]): Promise<readonly ProtectedResource[]> {
  const result: ProtectedResource[] = []
  for (const resource of resources) {
    const path = resolve(resource.path), existingParent = await nearestExisting(path)
    const canonical = resolve(await realpath(existingParent), relative(existingParent, path))
    result.push({ ...resource, path })
    if (canonical !== path) result.push({ ...resource, path: canonical })
  }
  return result
}

export class WorkspaceFiles {
  readonly #parent: Promise<string>

  async pdfBytes(paths: readonly string[], path: string, fullAccess: boolean, signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted()
    const target = await this.existing(paths, path, fullAccess)
    const handle = await open(target, 'r')
    try {
      const info = await handle.stat()
      const maximum = 32 * 1024 * 1024
      if (!info.isFile() || info.size > maximum) throw new RequestError('PDF must be a regular file no larger than 32 MiB.')
      const bytes = Buffer.alloc(info.size + 1)
      let length = 0
      while (length < bytes.length) {
        signal.throwIfAborted()
        this.checkAuthorization()
        const read = await handle.read(bytes, length, bytes.length - length, null)
        if (!read.bytesRead) break
        length += read.bytesRead
      }
      if (length !== info.size || !bytes.subarray(0, Math.min(length, 1024)).includes(Buffer.from('%PDF-'))) throw new RequestError('File changed during reading or is not a PDF.')
      return bytes.subarray(0, length)
    } finally { await handle.close() }
  }

  constructor(readonly allowedParent: string, readonly allowedDirectories?: readonly DirectoryGrant[], readonly requiredPermissions: readonly DirectoryPermission[] = [], readonly consentedRoots: readonly string[] = [], readonly checkAuthorization: () => void = () => undefined, readonly protectedResources: readonly ProtectedResource[] = []) {
    this.#parent = realpath(allowedParent)
  }

  async validateRoots(paths: readonly string[], createIfMissing = false, allowMissing = false): Promise<{ readonly paths: readonly string[]; readonly created: boolean }> {
    this.checkAuthorization()
    const parent = await this.#parent
    const roots: string[] = []
    let created = false
    for (const value of paths) {
      const requested = resolve(isAbsolute(value) ? value : resolve(parent, value))
      const existingParent = await nearestExisting(requested)
      const candidate = resolve(await realpath(existingParent), relative(existingParent, requested))
      this.#checkProtected(candidate)
      if (!inside(parent, candidate) && !this.consentedRoots.some(root => inside(root, candidate))) throw new ResourceBoundaryError('Workspace path is outside the allowed parent.')
      if (allowMissing && !createIfMissing && candidate !== await realpath(existingParent)) {
        if (this.allowedDirectories && !this.allowedDirectories.some(directory => directory.permissions.length > 0 && containsDirectory(directory.path, candidate))) throw new DirectoryPolicyError('Workspace is outside this Core client閳ユ獨 authorized directories.')
        roots.push(candidate)
        continue
      }
      if (createIfMissing) {
        try {
          await stat(candidate)
        } catch (error) {
          if (!missing(error)) throw error
          this.checkAuthorization()
          await mkdir(candidate, { recursive: true })
          created = true
        }
      }
      const root = await realpath(candidate).catch(requestPathFailure)
      if (!inside(parent, root) && !this.consentedRoots.some(allowed => inside(allowed, root))) throw new ResourceBoundaryError('Workspace path is outside the allowed parent.')
      if (this.allowedDirectories && !this.allowedDirectories.some(directory => directory.permissions.length > 0 && containsDirectory(directory.path, root))) throw new DirectoryPolicyError('Workspace is outside this Core client閳ユ獨 authorized directories.')
      if (!(await stat(root).catch(requestPathFailure)).isDirectory()) throw new RequestError('Workspace path is invalid.')
      roots.push(root)
    }
    if (roots.length === 0) throw new RequestError('At least one Workspace path is required.')
    return { paths: roots, created }
  }

  async read(paths: readonly string[], path: string, fullAccess: boolean, maxBytes = 1048576,
    options: { readonly startLine?: number; readonly maxLines?: number; readonly offset?: number; readonly textOnly?: boolean; readonly signal?: AbortSignal;
      readonly directoryNulDelimited?: boolean; readonly directoryDigest?: string } = {}
  ): Promise<{ readonly content: string; readonly truncated: boolean; readonly offset: number; readonly next_offset: number; readonly eof: boolean; readonly size_bytes: number; readonly kind: string; readonly total_entries: number; readonly directory_digest?: string }> {
    const startLine = options.startLine ?? 1
    const maxLines = options.maxLines ?? Number.MAX_SAFE_INTEGER
    let position = options.offset ?? 0
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > 10485760) throw new RequestError('max_bytes must be between 4 and 10485760.')
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(maxLines) || maxLines < 1) throw new RequestError('Line numbers and limits must be positive integers.')
    if (!Number.isSafeInteger(position) || position < 0) throw new RequestError('offset must be a non-negative safe integer.')
    if (position !== 0 && startLine !== 1) throw new RequestError('Use start_line or offset, not both.')
    if (options.directoryDigest !== undefined && (!options.directoryNulDelimited || !/^[0-9a-f]{64}$/u.test(options.directoryDigest))) throw new RequestError('directory_digest requires a NUL-delimited directory listing and a SHA-256 digest.')
    if (options.directoryNulDelimited && position !== 0 && options.directoryDigest === undefined) throw new RequestError('directory_digest is required to continue a NUL-delimited directory listing.')
    options.signal?.throwIfAborted()
    const target = await this.existing(paths, path, fullAccess, false)
    const directory = (await stat(target)).isDirectory()
    this.checkPermissions(target, directory ? ['list'] : this.requiredPermissions)
    if (directory) return readDirectory(target, position, startLine, maxLines, maxBytes, options.directoryNulDelimited === true, options.directoryDigest, options.signal)
    if (options.directoryNulDelimited || options.directoryDigest !== undefined) throw new RequestError('Directory listing options require a directory.')
    const handle = await open(target, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new RequestError('Read path must be a regular file.')
      if (position > info.size) throw new RequestError('offset is beyond the end of the file.')
      if (startLine > 1) {
        const scan = Buffer.alloc(65536)
        let line = 1
        while (line < startLine) {
          options.signal?.throwIfAborted()
          const { bytesRead } = await handle.read(scan, 0, scan.length, position)
          if (bytesRead === 0) break
          let consumed = 0
          while (consumed < bytesRead && line < startLine) {
            if (scan[consumed] === 10) line += 1
            consumed += 1
          }
          position += consumed
        }
      }
      // Look ahead by one UTF-8 code point so a page never cuts a character in half.
      const buffer = Buffer.alloc(maxBytes + 4)
      let length = 0
      while (length < buffer.byteLength) {
        options.signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, position + length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      let end = Math.min(length, maxBytes)
      let lines = 0
      for (let index = 0; index < end; index += 1) {
        if (buffer[index] === 10 && ++lines === maxLines) { end = index + 1; break }
      }
      while (end < length && end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1
      if (options.textOnly && length > 0 && end === 0) throw new RequestError('File is not valid UTF-8, or offset splits a UTF-8 character.')
      const bytes = buffer.subarray(0, end)
      const content = options.textOnly ? utf8Text(bytes) : bytes.toString('utf8')
      const eof = end === length
      return { content, truncated: !eof, offset: position, next_offset: position + end, eof, size_bytes: info.size, kind: 'file', total_entries: 0 }
    } finally {
      await handle.close()
    }
  }

  async viewImage(paths: readonly string[], path: string, fullAccess: boolean): Promise<{ readonly data: string; readonly media_type: string }> {
    const handle = await open(await this.existing(paths, path, fullAccess), 'r')
    try {
      const maximum = 5 * 1024 * 1024
      const info = await handle.stat()
      if (!info.isFile()) throw new RequestError('Image path must be a regular file.')
      if (info.size > maximum) throw new RequestError('Image exceeds the 5 MiB limit.')
      const buffer = Buffer.alloc(maximum + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset > maximum) throw new RequestError('Image exceeds the 5 MiB limit.')
      const bytes = buffer.subarray(0, offset)
      const mediaType = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
        : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg'
        : ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ? 'image/gif'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null
      if (mediaType === null) throw new RequestError('Unsupported image format. Expected PNG, JPEG, GIF or WebP.')
      return { data: bytes.toString('base64'), media_type: mediaType }
    } finally {
      await handle.close()
    }
  }

  // Returns the change to be made instead of making it: the caller records the exact before/after
  // bytes in the file history first, because after the write the before bytes are unrecoverable.
  // `before` is the raw bytes so history can restore the exact original file.
  async planEdit(paths: readonly string[], path: string, operation: string, content: string | undefined, edits: readonly FileEdit[], fullAccess: boolean): Promise<PlannedChange> {
    if (!['create', 'edit', 'rewrite'].includes(operation)) fileError('EDIT_INVALID', path, 'operation must be create, edit, or rewrite.')
    if (operation === 'edit' ? content !== undefined || edits.length === 0 || edits.length > 128 : content === undefined || edits.length !== 0) {
      fileError('EDIT_INVALID', path, 'create/rewrite require content and omit edits; edit requires 1..128 edits and omits content.')
    }
    checkTextSize(path, content === undefined ? edits.reduce((size, edit) => size + Buffer.byteLength(edit.old_string) + Buffer.byteLength(edit.new_string), 0) : Buffer.byteLength(content))
    const target = await this.canonical(paths, path, fullAccess)
    let before: Buffer | null = null
    if (operation === 'create') {
      const exists = await lstat(target).then(() => true, (error: unknown) => { if (!missing(error)) throw error; return false })
      if (exists) fileError('FILE_ALREADY_EXISTS', path, 'create requires a target that does not exist.')
    } else before = await editableBytes(target, path)
    const after = operation === 'edit'
      ? Buffer.from(literalEdits(path, fileText(before ?? Buffer.alloc(0), path), edits))
      : Buffer.from(content ?? '', 'utf8')
    return { path: target, root: await this.root(paths, target, fullAccess), before, after, unitsApplied: operation === 'edit' ? edits.length : 1 }
  }

  async planPatch(paths: readonly string[], path: string, patch: string, fullAccess: boolean): Promise<PlannedChange> {
    checkTextSize(path, Buffer.byteLength(patch))
    const target = await this.canonical(paths, path, fullAccess)
    const before = await editableBytes(target, path)
    const updated = contextualPatch(path, fileText(before, path), patch)
    return { path: target, root: await this.root(paths, target, fullAccess), before, after: Buffer.from(updated.content), unitsApplied: updated.hunks }
  }

  // The canonical absolute path a change will land on: resolved through symlinks when the target
  // already exists, so two spellings of one file agree on it. Two reasons this matters. It is the key
  // the Executor serializes writes on -- Core's Resource Claims compare path strings synchronously and
  // cannot resolve symlinks, junctions or aliases, so only this side knows which spellings are the
  // same file. And writes are atomic rename-into-place, which would otherwise replace a symlink with a
  // regular file instead of writing through it.
  async canonical(paths: readonly string[], path: string, fullAccess: boolean): Promise<string> {
    try {
      return await this.existing(paths, path, fullAccess)
    } catch (error) {
      if (!(error instanceof RequestError && error.kind === 'not_found')) throw error
      // Missing, or a broken link: fall back to the unresolved target, which re-checks containment.
      return await this.target(paths, path, fullAccess)
    }
  }

  // Which Workspace root a validated path resolved under. Multi-root Workspaces make a bare
  // relative path ambiguous, so the history record keeps both. Empty when full_access put the path
  // outside every root.
  async root(paths: readonly string[], target: string, fullAccess: boolean): Promise<string> {
    const roots = fullAccess ? await rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
    return roots.find((candidate) => inside(candidate, target)) ?? ''
  }

  async browse(paths: readonly string[], path: string, fullAccess: boolean): Promise<{ readonly path: string; readonly entries: readonly FileEntry[] }> {
    const target = await this.existing(paths, path || '.', fullAccess)
    if (!(await stat(target)).isDirectory()) throw new RequestError('Browse path is not a directory.')
    return { path: target, entries: await entries(target) }
  }

  async browseParent(path: string): Promise<{ readonly parent: string; readonly path: string; readonly entries: readonly FileEntry[] }> {
    const parent = await this.#parent
    if (this.allowedDirectories && resolve(parent, path || '.') === parent) {
      return { parent, path: '', entries: this.allowedDirectories.filter(directory => directory.permissions.includes('list')).map(directory => ({ name: relative(parent, directory.path).replaceAll(sep, '/') || '.', isDirectory: true })) }
    }
    const target = await realpath(resolve(parent, path || '.')).catch(requestPathFailure)
    this.checkPermissions(target)
    if (!inside(parent, target)) throw new ResourceBoundaryError('Browse path is outside the allowed parent.')
    if (!(await stat(target)).isDirectory()) throw new RequestError('Browse path is not a directory.')
    return { parent, path: relative(parent, target).replaceAll(sep, '/'), entries: await entries(target) }
  }

  async *walk(paths: readonly string[], path: string, includeHidden: boolean, fullAccess: boolean, options: WalkOptions = {}): AsyncGenerator<WalkedFile> {
    const roots = fullAccess && isAbsolute(path) ? [resolve(path)] : (await this.validateRoots(paths)).paths
    const selected = !fullAccess && isAbsolute(path) ? roots.filter((root) => inside(root, resolve(path))) : roots
    if (selected.length === 0) throw new ResourceBoundaryError('Path escapes the Workspace.')
    for (const selectedRoot of selected) {
      options.signal?.throwIfAborted()
      const start = await this.existing([selectedRoot], path || '.', fullAccess)
      const root = fullAccess && !inside(selectedRoot, start) ? start : selectedRoot
      if (!fullAccess && !inside(root, start)) continue
      const info = await stat(start)
      if (info.isFile()) {
        options.onIgnoreStatus?.('explicit_file')
        yield { absolutePath: start, relativePath: relative(root, start).replaceAll(sep, '/') }
        continue
      }
      if (!info.isDirectory()) throw new RequestError('Search path must be a file or directory.')
      this.checkPermissions(root)
      const status: IgnoreStatus = options.respectIgnore !== true ? 'disabled' : await gitRoot(root) ? 'applied' : 'not_applicable'
      options.onIgnoreStatus?.(status)
      let layers: readonly IgnoreLayer[] = []
      let current = root
      let ignored = false
      if (status === 'applied') {
        for (const part of relative(root, start).split(sep).filter(Boolean)) {
          layers = await this.#ignoreLayer(root, current, layers, options.signal)
          const next = resolve(current, part)
          if (isIgnored(layers, next, true)) { ignored = true; options.onIgnoredPath?.(); break }
          current = next
        }
      }
      if (!ignored) yield* this.#walkDirectory(root, start, includeHidden, status === 'applied', layers, options.signal)
    }
  }

  async *#walkDirectory(root: string, directory: string, includeHidden: boolean, respectIgnore: boolean,
    layers: readonly IgnoreLayer[], signal?: AbortSignal): AsyncGenerator<WalkedFile> {
    signal?.throwIfAborted()
    this.checkPermissions(directory)
    const active = respectIgnore ? await this.#ignoreLayer(root, directory, layers, signal) : layers
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      signal?.throwIfAborted()
      if ((!includeHidden && entry.name.startsWith('.')) || entry.isSymbolicLink()) continue
      if (!entry.isDirectory() && !entry.isFile()) continue
      const child = resolve(directory, entry.name)
      if (respectIgnore && isIgnored(active, child, entry.isDirectory())) continue
      try {
        const canonical = await realpath(child)
        if (!inside(root, canonical)) throw new ResourceBoundaryError('Path escapes the Workspace.')
        if (this.#isProtected(canonical)) continue
        this.checkPermissions(canonical)
        if (entry.isDirectory()) yield* this.#walkDirectory(root, canonical, includeHidden, respectIgnore, active, signal)
        else yield { absolutePath: canonical, relativePath: relative(root, canonical).replaceAll(sep, '/') }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
  }

  async #ignoreLayer(root: string, directory: string, layers: readonly IgnoreLayer[], signal?: AbortSignal): Promise<readonly IgnoreLayer[]> {
    signal?.throwIfAborted()
    this.checkPermissions(directory)
    const path = resolve(directory, '.gitignore')
    let info
    try { info = await lstat(path) } catch (error) { if (missing(error)) return layers; throw error }
    if (!info.isFile()) return layers
    const canonical = await this.existing([root], path, false, false)
    // Ignore rules are internal search metadata. Only the visibility decision leaves the walker.
    const content = await this.read([root], canonical, false, 1048576, { textOnly: true, ...(signal === undefined ? {} : { signal }) })
    if (content.truncated) throw new RequestError('.gitignore exceeds the 1 MiB limit.')
    return [...layers, { directory, matcher: ignore({ ignorecase: false }).add(content.content) }]
  }

  checkPermissions(path: string, permissions = this.requiredPermissions): void {
    this.checkAuthorization()
    this.#checkProtected(path)
    if (this.allowedDirectories) requireDirectoryPermissions(this.allowedDirectories, path, permissions)
  }

  #isProtected(path: string): boolean {
    return this.protectedResources.some(resource => {
      if (resource.kind === 'directory') return inside(resource.path, path)
      if (relative(resource.path, path) === '') return true
      return resource.kind === 'file_family' && path[resource.path.length] === '.' &&
        relative(resource.path, path.slice(0, resource.path.length)) === '' && relative(dirname(resource.path), dirname(path)) === ''
    })
  }

  #checkProtected(path: string): void {
    if (this.#isProtected(path)) throw new ResourceBoundaryError('Executor control resources are not accessible through Workspace operations.')
  }

  async existing(paths: readonly string[], path: string, fullAccess = false, checkPermissions = true): Promise<string> {
    const roots = fullAccess ? await rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
    const candidate = await realpath(resolvePath(roots, path)).catch(requestPathFailure)
    if (!fullAccess && !roots.some((root) => inside(root, candidate))) throw new ResourceBoundaryError('Path escapes the Workspace.')
    if (checkPermissions) this.checkPermissions(candidate)
    return candidate
  }

  async target(paths: readonly string[], path: string, fullAccess = false): Promise<string> {
    const roots = fullAccess ? await rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
    const candidate = resolvePath(roots, path)
    const existingParent = await nearestExisting(dirname(candidate))
    const resolvedParent = await realpath(existingParent)
    if (!fullAccess && !roots.some((root) => inside(root, resolvedParent))) throw new ResourceBoundaryError('Path escapes the Workspace.')
    const canonicalTarget = resolve(resolvedParent, relative(existingParent, candidate))
    this.checkPermissions(canonicalTarget)
    return canonicalTarget
  }
}

// Workspace files are written through this so a crash cannot leave a half-written file: the failure
// mode is "the write did not happen", not "the file is corrupt". On Windows a rename over a file
// held open by another process fails, which lands in that same safe case. Callers must have
// validated the path through WorkspaceFiles first; this function does no containment checking.
export async function writeAtomic(path: string, bytes: Buffer, createOnly = false, authorize: () => void = () => undefined): Promise<void> {
  authorize()
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    const mode = await stat(path).then((info) => info.mode, (error: unknown) => { if (!missing(error)) throw error; return undefined })
    await writeFile(temporary, bytes)
    if (mode !== undefined) await chmod(temporary, mode)
    authorize()
    if (createOnly) {
      await link(temporary, path)
      await unlink(temporary).catch(() => undefined)
    } else await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

function utf8Text(bytes: Buffer, allowNul = false): string {
  if (!allowNul && bytes.includes(0)) throw new RequestError('File contains binary data; use a binary-aware tool instead.')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new RequestError('File is not valid UTF-8, or offset splits a UTF-8 character.') }
}

async function entries(path: string): Promise<readonly FileEntry[]> {
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

async function gitRoot(root: string): Promise<boolean> {
  try {
    const marker = await lstat(resolve(root, '.git'))
    return marker.isDirectory() || marker.isFile()
  } catch (error) { if (missing(error)) return false; throw error }
}

function isIgnored(layers: readonly IgnoreLayer[], path: string, directory: boolean): boolean {
  let ignored = false
  for (const layer of layers) {
    const name = relative(layer.directory, path).replaceAll(sep, '/') + (directory ? '/' : '')
    const result = layer.matcher.test(name)
    if (result.ignored) ignored = true
    else if (result.unignored) ignored = false
  }
  return ignored
}

function resolvePath(roots: readonly string[], path: string): string {
  const primary = roots[0]
  if (primary === undefined) throw new RequestError('Workspace root is missing.')
  return isAbsolute(path) ? resolve(path) : resolve(primary, path)
}

async function rootsForFullAccess(paths: readonly string[]): Promise<readonly string[]> {
  if (paths.length === 0) throw new RequestError('At least one Workspace path is required.')
  return Promise.all(paths.map((path) => realpath(resolve(path)).catch(requestPathFailure)))
}

async function nearestExisting(path: string): Promise<string> {
  let current = path
  for (;;) {
    try {
      await stat(current)
      return current
    } catch (error) {
      if (!missing(error)) throw error
      const parent = dirname(current)
      if (parent === current) throw error
      current = parent
    }
  }
}

function inside(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function fileText(bytes: Buffer, path: string): string {
  try { return utf8Text(bytes) }
  catch { return fileError('FILE_NOT_TEXT', path, 'Target must be a UTF-8 text file without binary data.') }
}

async function editableBytes(target: string, path: string): Promise<Buffer> {
  let handle
  try { handle = await open(target, 'r') }
  catch (error) { if (missing(error)) fileError('FILE_NOT_FOUND', path, 'Target file does not exist.'); throw error }
  try {
    const info = await handle.stat()
    if (!info.isFile()) fileError('FILE_NOT_TEXT', path, 'Target must be a regular UTF-8 file.')
    checkTextSize(path, info.size)
    const bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    checkTextSize(path, length)
    if (length !== info.size) throw new RequestError('File changed during edit planning; retry the operation.', 'conflict')
    const content = bytes.subarray(0, length)
    fileText(content, path)
    return content
  } finally { await handle.close() }
}

interface DirectoryListing {
  path: string
  nulDelimited: boolean
  names: ReadonlySet<string>
  bytes: Buffer
  digest: string | undefined
}

// Keep one bounded listing for consecutive pages. Re-enumerate names and types so a
// rename cannot be hidden by a coarse directory mtime or a missed watcher event.
let previousListing: DirectoryListing | undefined

async function readDirectory(path: string, offset: number, startLine: number, maxLines: number, maxBytes: number,
  nulDelimited: boolean, expectedDigest?: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const names = (await readdir(path, { withFileTypes: true })).map(entry => entry.name + (entry.isDirectory() ? '/' : ''))
  const cachedNames = previousListing?.names
  let listing = previousListing
  if (!listing || !cachedNames || listing.path !== path || listing.nulDelimited !== nulDelimited || listing.names.size !== names.length
    || !names.every(name => cachedNames.has(name))) {
    const terminator = nulDelimited ? '\0' : '\n'
    const bytes = Buffer.from(names.length ? names.sort().join(terminator) + terminator : '')
    listing = { path, nulDelimited, names: new Set(names), bytes, digest: nulDelimited ? createHash('sha256').update(bytes).digest('hex') : undefined }
    previousListing = bytes.length <= 8 * 1024 * 1024 && names.length <= 65536 ? listing : undefined
  }
  const { bytes, digest: directoryDigest } = listing
  if (expectedDigest !== undefined && expectedDigest !== directoryDigest) throw new RequestError('Directory contents changed; restart the listing.', 'conflict')
  signal?.throwIfAborted()
  if (offset > bytes.length) throw new RequestError('offset is beyond the end of the directory listing.')
  if (startLine > 1) {
    let line = 1
    while (offset < bytes.length && line < startLine) { if (bytes[offset] === (nulDelimited ? 0 : 10)) line += 1; offset += 1 }
  }
  let end = Math.min(bytes.length, offset + maxBytes)
  let lines = 0
  for (let index = offset; index < end; index += 1) { if (bytes[index] === (nulDelimited ? 0 : 10) && ++lines === maxLines) { end = index + 1; break } }
  while (end < bytes.length && end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  const content = utf8Text(bytes.subarray(offset, end), nulDelimited)
  return { content, truncated: end < bytes.length, offset, next_offset: end, eof: end === bytes.length,
    size_bytes: bytes.length, kind: 'directory', total_entries: names.length, ...(directoryDigest === undefined ? {} : { directory_digest: directoryDigest }) }
}
