import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'
import { containsDirectory, DirectoryPolicyError, requireDirectoryPermissions, type DirectoryGrant, type DirectoryPermission } from './directory-policy.js'
import { checkTextSize, fileError, literalEdits, type FileEdit } from './file-edits.js'
import { errnoCode, isMissing, isProtectedPath, isUncPath, pathKey, validateCallerPath, type ProtectedResource } from './path-utils.js'
import { RequestError, requestPathFailure } from './request-error.js'

export type { ProtectedResource }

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

const READ_FILE_FLAGS = process.platform === 'win32'
  ? fsConstants.O_RDONLY
  : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK

/** Open a verified regular file without blocking libuv threads on POSIX FIFOs or device nodes. */
export async function openRegularFile(target: string): Promise<FileHandle> {
  const preInfo = await stat(target).catch(requestPathFailure)
  if (!preInfo.isFile()) throw new RequestError('Read path must be a regular file.')
  const handle = await open(target, READ_FILE_FLAGS).catch(requestPathFailure)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new RequestError('Read path must be a regular file.')
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** Keep both configured names and canonical targets, including not-yet-created control files. */
export async function resolveProtectedResources(resources: readonly ProtectedResource[]): Promise<readonly ProtectedResource[]> {
  const result: ProtectedResource[] = []
  for (const resource of resources) {
    const path = resolve(resource.path), existingParent = await nearestExisting(path)
    const canonical = resolve(await realpath(existingParent), relative(existingParent, path))
    result.push({ ...resource, path })
    if (pathKey(canonical) !== pathKey(path)) result.push({ ...resource, path: canonical })
  }
  return result
}

export class WorkspaceFiles {
  #parentPromise: Promise<string> | undefined

  constructor(
    readonly allowedParent: string,
    readonly allowedDirectories?: readonly DirectoryGrant[],
    readonly requiredPermissions: readonly DirectoryPermission[] = [],
    readonly consentedRoots: readonly string[] = [],
    readonly checkAuthorization: () => void = () => undefined,
    readonly protectedResources: readonly ProtectedResource[] = [],
    cachedParent?: Promise<string>
  ) {
    this.#parentPromise = cachedParent
  }

  /** Clone this boundary with authorization checks disabled (used only for atomic patch rollback). */
  withoutAuthorizationCheck(): WorkspaceFiles {
    return new WorkspaceFiles(
      this.allowedParent,
      this.allowedDirectories,
      this.requiredPermissions,
      this.consentedRoots,
      () => undefined,
      this.protectedResources,
      this.#parentPromise
    )
  }

  #parent(): Promise<string> {
    if (this.#parentPromise !== undefined) return this.#parentPromise
    const pending = realpath(this.allowedParent)
    this.#parentPromise = pending
    return pending.catch((error: unknown) => {
      if (this.#parentPromise === pending) this.#parentPromise = undefined
      throw error
    })
  }

  async validateRoots(paths: readonly string[], createIfMissing = false, allowMissing = false): Promise<{ readonly paths: readonly string[]; readonly created: boolean }> {
    this.checkAuthorization()
    const parent = await this.#parent()
    const allowUnc = isUncPath(parent)
    const roots: string[] = []
    let created = false
    for (const value of paths) {
      validateCallerPath(value, allowUnc)
      const requested = resolve(isAbsolute(value) ? value : resolve(parent, value))
      if (!allowUnc && isUncPath(requested)) throw new RequestError('UNC paths are not permitted without full access.', 'permission_denied')
      const existingParent = await nearestExisting(requested)
      const resolvedExisting = await realpath(existingParent)
      const candidate = resolve(resolvedExisting, relative(existingParent, requested))
      this.#checkProtected(candidate)
      if (!containsDirectory(parent, candidate) && !this.consentedRoots.some(root => containsDirectory(root, candidate))) {
        throw new ResourceBoundaryError('Workspace path is outside the allowed parent.')
      }
      if (allowMissing && !createIfMissing && candidate !== resolvedExisting) {
        if (this.allowedDirectories && !this.allowedDirectories.some(directory => directory.permissions.length > 0 && containsDirectory(directory.path, candidate))) {
          throw new DirectoryPolicyError("Workspace is outside this Core client's authorized directories.")
        }
        roots.push(candidate)
        continue
      }
      if (createIfMissing) {
        try {
          await stat(candidate)
        } catch (error) {
          if (!isMissing(error)) throw error
          this.checkAuthorization()
          await mkdir(candidate, { recursive: true })
          created = true
        }
      }
      const root = await realpath(candidate).catch(requestPathFailure)
      this.#checkProtected(root)
      if (!containsDirectory(parent, root) && !this.consentedRoots.some(allowed => containsDirectory(allowed, root))) {
        throw new ResourceBoundaryError('Workspace path is outside the allowed parent.')
      }
      if (this.allowedDirectories && !this.allowedDirectories.some(directory => directory.permissions.length > 0 && containsDirectory(directory.path, root))) {
        throw new DirectoryPolicyError("Workspace is outside this Core client's authorized directories.")
      }
      if (!(await stat(root).catch(requestPathFailure)).isDirectory()) throw new RequestError('Workspace path is invalid.')
      roots.push(root)
    }
    if (roots.length === 0) throw new RequestError('At least one Workspace path is required.')
    return { paths: roots, created }
  }

  async resolveRoots(paths: readonly string[], fullAccess: boolean): Promise<readonly string[]> {
    return fullAccess ? rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
  }

  rootInRoots(roots: readonly string[], target: string): string {
    return roots.find((candidate) => containsDirectory(candidate, target)) ?? ''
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
    if (options.directoryDigest !== undefined && !/^[0-9a-f]{64}$/u.test(options.directoryDigest)) throw new RequestError('directory_digest must be a SHA-256 digest.')
    if (options.directoryNulDelimited && position !== 0 && options.directoryDigest === undefined) throw new RequestError('directory_digest is required to continue a NUL-delimited directory listing.')
    options.signal?.throwIfAborted()
    const target = await this.existing(paths, path, fullAccess, false)
    const targetInfo = await stat(target).catch(requestPathFailure)
    const directory = targetInfo.isDirectory()
    this.checkPermissions(target, directory ? ['list'] : this.requiredPermissions)
    if (directory) {
      return readDirectory(target, position, startLine, maxLines, maxBytes, options.directoryNulDelimited === true,
        options.directoryDigest, options.signal, entryPath => this.#isProtected(entryPath))
    }
    if (options.directoryNulDelimited || options.directoryDigest !== undefined) throw new RequestError('Directory listing options require a directory.')
    if (!targetInfo.isFile()) throw new RequestError('Read path must be a regular file.')
    const handle = await openRegularFile(target)
    try {
      const info = await handle.stat()
      if (position > info.size) throw new RequestError('offset is beyond the end of the file.')
      if (startLine > 1) {
        const scan = Buffer.allocUnsafe(65536)
        let line = 1
        while (line < startLine) {
          options.signal?.throwIfAborted()
          const { bytesRead } = await handle.read(scan, 0, scan.length, position)
          if (bytesRead === 0) break
          let consumed = 0
          while (consumed < bytesRead && line < startLine) {
            const nl = scan.indexOf(10, consumed)
            if (nl === -1 || nl >= bytesRead) {
              consumed = bytesRead
              break
            }
            line += 1
            consumed = nl + 1
          }
          position += consumed
        }
      }
      return await readFilePage(handle, info.size, position, maxBytes, maxLines, options.textOnly === true, options.signal)
    } finally {
      await handle.close()
    }
  }

  /** Stream UTF-8 pages from an already-validated regular file (avoids repeated validateRoots/realpath/open in Grep). */
  async *readValidatedFilePages(canonicalFile: string, maxBytes: number, pageSize: number, signal?: AbortSignal): AsyncGenerator<{ readonly content: string; readonly offset: number; readonly nextOffset: number; readonly eof: boolean }> {
    signal?.throwIfAborted()
    this.checkPermissions(canonicalFile)
    const handle = await openRegularFile(canonicalFile)
    try {
      const info = await handle.stat()
      let offset = 0
      for (;;) {
        signal?.throwIfAborted()
        const limit = Math.min(maxBytes - offset, pageSize)
        if (limit < 4) break
        const page = await readFilePage(handle, info.size, offset, limit, Number.MAX_SAFE_INTEGER, false, signal)
        yield { content: page.content, offset, nextOffset: page.next_offset, eof: page.eof }
        if (page.eof || page.next_offset === offset || maxBytes - page.next_offset < 4) break
        offset = page.next_offset
      }
    } finally {
      await handle.close()
    }
  }

  async viewImage(paths: readonly string[], path: string, fullAccess: boolean): Promise<{ readonly data: string; readonly media_type: string }> {
    const handle = await openRegularFile(await this.existing(paths, path, fullAccess))
    try {
      const maximum = 5 * 1024 * 1024
      const info = await handle.stat()
      if (info.size > maximum) throw new RequestError('Image exceeds the 5 MiB limit.')
      const buffer = Buffer.allocUnsafe(Math.min(info.size + 1, maximum + 1))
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
    const roots = await this.resolveRoots(paths, fullAccess)
    const target = await this.canonicalInRoots(roots, path, fullAccess)
    let before: Buffer | null = null
    let updated = content
    if (operation === 'create') {
      const exists = await lstat(target).then(() => true, (error: unknown) => { if (!isMissing(error)) throw error; return false })
      if (exists) fileError('FILE_ALREADY_EXISTS', path, 'create requires a target that does not exist.')
    } else {
      const original = await readEditableFile(target, path)
      before = original.bytes
      if (operation === 'edit') updated = literalEdits(path, original.text, edits)
    }
    const after = Buffer.from(updated ?? '', 'utf8')
    return { path: target, root: this.rootInRoots(roots, target), before, after, unitsApplied: operation === 'edit' ? edits.length : 1 }
  }

  // The canonical absolute path a change will land on: resolved through symlinks when the target
  // already exists, so two spellings of one file agree on it.
  async canonical(paths: readonly string[], path: string, fullAccess: boolean): Promise<string> {
    const roots = await this.resolveRoots(paths, fullAccess)
    return this.canonicalInRoots(roots, path, fullAccess)
  }

  async canonicalInRoots(roots: readonly string[], path: string, fullAccess: boolean): Promise<string> {
    try {
      return await this.existingInRoots(roots, path, fullAccess)
    } catch (error) {
      if (!(error instanceof RequestError && error.kind === 'not_found')) throw error
      // Missing, or a broken link: fall back to the unresolved target, which re-checks containment.
      return await this.targetInRoots(roots, path, fullAccess)
    }
  }

  async root(paths: readonly string[], target: string, fullAccess: boolean): Promise<string> {
    return this.rootInRoots(await this.resolveRoots(paths, fullAccess), target)
  }

  async directory(paths: readonly string[], path: string, fullAccess: boolean): Promise<string> {
    const target = await this.existing(paths, path || '.', fullAccess)
    if (!(await stat(target).catch(requestPathFailure)).isDirectory()) throw new RequestError('Browse path is not a directory.')
    return target
  }

  async browseParent(path: string): Promise<{ readonly parent: string; readonly path: string; readonly entries: readonly FileEntry[] }> {
    const parent = await this.#parent()
    const allowUnc = isUncPath(parent)
    validateCallerPath(path || '.', allowUnc)
    const resolved = resolve(parent, path || '.')
    if (!allowUnc && isUncPath(resolved)) throw new RequestError('UNC paths are not permitted without full access.', 'permission_denied')
    if (this.allowedDirectories && pathKey(resolved) === pathKey(parent)) {
      return {
        parent,
        path: '',
        entries: this.allowedDirectories
          .filter(directory => directory.permissions.includes('list'))
          .map(directory => ({ name: relative(parent, directory.path).replaceAll(sep, '/') || '.', isDirectory: true }))
      }
    }
    const target = await realpath(resolved).catch((error: unknown) => {
      if (!containsDirectory(parent, resolved)) throw new ResourceBoundaryError('Browse path is outside the allowed parent.')
      return requestPathFailure(error)
    })
    this.checkPermissions(target)
    if (!containsDirectory(parent, target)) throw new ResourceBoundaryError('Browse path is outside the allowed parent.')
    if (!(await stat(target).catch(requestPathFailure)).isDirectory()) throw new RequestError('Browse path is not a directory.')
    return { parent, path: relative(parent, target).replaceAll(sep, '/'), entries: await entries(target, entryPath => this.#isProtected(entryPath)) }
  }

  async *walk(paths: readonly string[], path: string, includeHidden: boolean, fullAccess: boolean, options: WalkOptions = {}): AsyncGenerator<WalkedFile> {
    validateCallerPath(path || '.', fullAccess)
    const roots = fullAccess && isAbsolute(path) ? [resolve(path)] : (await this.validateRoots(paths)).paths
    const selected = !fullAccess && isAbsolute(path) ? roots.filter((root) => containsDirectory(root, resolve(path))) : roots
    if (selected.length === 0) throw new ResourceBoundaryError('Path escapes the Workspace.')
    let matchedAny = false
    let lastNotFound: Error | undefined
    for (const selectedRoot of selected) {
      options.signal?.throwIfAborted()
      let start: string
      try {
        start = await this.existingInRoots(isAbsolute(path) ? roots : [selectedRoot], path || '.', fullAccess)
      } catch (error) {
        if (selected.length > 1 && !isAbsolute(path) && error instanceof RequestError && error.kind === 'not_found') {
          lastNotFound = error
          continue
        }
        throw error
      }
      matchedAny = true
      const root = fullAccess && !containsDirectory(selectedRoot, start) ? start : selectedRoot
      if (!fullAccess && !roots.some(candidate => containsDirectory(candidate, start))) continue
      const effectiveRoot = containsDirectory(root, start) ? root : (roots.find(candidate => containsDirectory(candidate, start)) ?? root)
      const info = await stat(start).catch(requestPathFailure)
      if (info.isFile()) {
        options.onIgnoreStatus?.('explicit_file')
        yield { absolutePath: start, relativePath: relative(effectiveRoot, start).replaceAll(sep, '/') }
        continue
      }
      if (!info.isDirectory()) throw new RequestError('Search path must be a file or directory.')
      this.checkPermissions(start)
      const status: IgnoreStatus = options.respectIgnore !== true ? 'disabled' : await gitRoot(effectiveRoot) ? 'applied' : 'not_applicable'
      options.onIgnoreStatus?.(status)
      let layers: readonly IgnoreLayer[] = []
      let current = effectiveRoot
      let ignored = false
      if (status === 'applied') {
        for (const part of relative(effectiveRoot, start).split(sep).filter(Boolean)) {
          layers = await this.#ignoreLayer(effectiveRoot, current, layers, fullAccess, options.signal)
          const next = resolve(current, part)
          if (isIgnored(layers, next, true)) { ignored = true; options.onIgnoredPath?.(); break }
          current = next
        }
      }
      if (!ignored) yield* this.#walkDirectory(effectiveRoot, start, includeHidden, status === 'applied', fullAccess, layers, options.signal)
    }
    if (!matchedAny && lastNotFound !== undefined) throw lastNotFound
  }

  async *#walkDirectory(root: string, directory: string, includeHidden: boolean, respectIgnore: boolean, fullAccess: boolean,
    layers: readonly IgnoreLayer[], signal?: AbortSignal): AsyncGenerator<WalkedFile> {
    signal?.throwIfAborted()
    this.checkPermissions(directory)
    const active = respectIgnore ? await this.#ignoreLayer(root, directory, layers, fullAccess, signal) : layers
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      signal?.throwIfAborted()
      if ((!includeHidden && entry.name.startsWith('.')) || entry.isSymbolicLink()) continue
      if (!entry.isDirectory() && !entry.isFile()) continue
      const child = resolve(directory, entry.name)
      if (respectIgnore && isIgnored(active, child, entry.isDirectory())) continue
      try {
        const canonical = await realpath(child)
        if (!containsDirectory(root, canonical)) throw new ResourceBoundaryError('Path escapes the Workspace.')
        if (this.#isProtected(canonical)) continue
        this.checkPermissions(canonical)
        if (entry.isDirectory()) yield* this.#walkDirectory(root, canonical, includeHidden, respectIgnore, fullAccess, active, signal)
        else yield { absolutePath: canonical, relativePath: relative(root, canonical).replaceAll(sep, '/') }
      } catch (error) {
        const code = errnoCode(error)
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error
      }
    }
  }

  async #ignoreLayer(root: string, directory: string, layers: readonly IgnoreLayer[], fullAccess: boolean, signal?: AbortSignal): Promise<readonly IgnoreLayer[]> {
    signal?.throwIfAborted()
    this.checkPermissions(directory)
    const path = resolve(directory, '.gitignore')
    let info
    try { info = await lstat(path) } catch (error) { if (isMissing(error)) return layers; throw error }
    if (!info.isFile()) return layers
    const canonical = await realpath(path).catch(requestPathFailure)
    if (!fullAccess && !containsDirectory(root, canonical)) throw new ResourceBoundaryError('Path escapes the Workspace.')
    this.#checkProtected(canonical)
    const handle = await openRegularFile(canonical)
    try {
      const fileInfo = await handle.stat()
      if (fileInfo.size > 1048576) throw new RequestError('.gitignore exceeds the 1 MiB limit.')
      const page = await readFilePage(handle, fileInfo.size, 0, 1048576, Number.MAX_SAFE_INTEGER, true, signal)
      if (page.truncated) throw new RequestError('.gitignore exceeds the 1 MiB limit.')
      return [...layers, { directory, matcher: ignore({ ignorecase: false }).add(page.content) }]
    } finally {
      await handle.close()
    }
  }

  checkPermissions(path: string, permissions = this.requiredPermissions): void {
    this.checkAuthorization()
    this.#checkProtected(path)
    if (this.allowedDirectories) requireDirectoryPermissions(this.allowedDirectories, path, permissions)
  }

  #isProtected(path: string): boolean {
    return isProtectedPath(this.protectedResources, path)
  }

  #checkProtected(path: string): void {
    if (this.#isProtected(path)) throw new ResourceBoundaryError('Executor control resources are not accessible through Workspace operations.')
  }

  async existing(paths: readonly string[], path: string, fullAccess = false, checkPermissions = true): Promise<string> {
    const roots = await this.resolveRoots(paths, fullAccess)
    return this.existingInRoots(roots, path, fullAccess, checkPermissions)
  }

  async existingInRoots(roots: readonly string[], path: string, fullAccess = false, checkPermissions = true): Promise<string> {
    const allowUnc = fullAccess || roots.some(isUncPath)
    validateCallerPath(path, allowUnc)
    const resolved = resolvePath(roots, path)
    if (!allowUnc && isUncPath(resolved)) throw new RequestError('UNC paths are not permitted without full access.', 'permission_denied')
    const candidate = await realpath(resolved).catch((error: unknown) => {
      if (!fullAccess && !roots.some(root => containsDirectory(root, resolved))) {
        throw new ResourceBoundaryError('Path escapes the Workspace.')
      }
      return requestPathFailure(error)
    })
    if (!fullAccess && !roots.some((root) => containsDirectory(root, candidate))) throw new ResourceBoundaryError('Path escapes the Workspace.')
    if (checkPermissions) this.checkPermissions(candidate)
    return candidate
  }

  async target(paths: readonly string[], path: string, fullAccess = false): Promise<string> {
    const roots = await this.resolveRoots(paths, fullAccess)
    return this.targetInRoots(roots, path, fullAccess)
  }

  async targetInRoots(roots: readonly string[], path: string, fullAccess = false): Promise<string> {
    const allowUnc = fullAccess || roots.some(isUncPath)
    validateCallerPath(path, allowUnc)
    const candidate = resolvePath(roots, path)
    if (!allowUnc && isUncPath(candidate)) throw new RequestError('UNC paths are not permitted without full access.', 'permission_denied')
    const existingParent = await nearestExisting(dirname(candidate))
    const resolvedParent = await realpath(existingParent)
    if (!fullAccess && !roots.some((root) => containsDirectory(root, resolvedParent))) throw new ResourceBoundaryError('Path escapes the Workspace.')
    const canonicalTarget = resolve(resolvedParent, relative(existingParent, candidate))
    this.checkPermissions(canonicalTarget)
    return canonicalTarget
  }
}

// Workspace files are written through this so a crash cannot leave a half-written file: the failure
// mode is "the write did not happen", not "the file is corrupt". Callers must have validated the
// path through WorkspaceFiles first; this function does no containment checking.
export async function writeAtomic(path: string, bytes: Buffer, createOnly = false, authorize: () => void = () => undefined, explicitMode?: number): Promise<void> {
  authorize()
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    const existingMode = explicitMode !== undefined
      ? explicitMode
      : await lstat(path).then((info) => info.isFile() ? info.mode & 0o777 : undefined, (error: unknown) => { if (!isMissing(error)) throw error; return undefined })
    await writeFile(temporary, bytes, { flag: 'wx', mode: existingMode ?? 0o666, flush: true })
    if (existingMode !== undefined) await chmod(temporary, existingMode)
    authorize()
    if (createOnly) {
      try {
        await link(temporary, path)
      } catch (error) {
        if (errnoCode(error) === 'EEXIST') throw new RequestError('Target file already exists.', 'conflict')
        throw error
      }
      await unlink(temporary).catch(() => undefined)
    } else await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

async function readFilePage(
  handle: FileHandle,
  fileSize: number,
  position: number,
  maxBytes: number,
  maxLines: number,
  textOnly: boolean,
  signal?: AbortSignal
): Promise<{ readonly content: string; readonly truncated: boolean; readonly offset: number; readonly next_offset: number; readonly eof: boolean; readonly size_bytes: number; readonly kind: string; readonly total_entries: number }> {
  // Look ahead by one UTF-8 code point so a page never cuts a character in half.
  const buffer = Buffer.allocUnsafe(maxBytes + 4)
  let length = 0
  while (length < buffer.byteLength) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, position + length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  let end = Math.min(length, maxBytes)
  if (maxLines < Number.MAX_SAFE_INTEGER) {
    let lines = 0
    let cursor = 0
    while (cursor < end) {
      const nl = buffer.indexOf(10, cursor)
      if (nl === -1 || nl >= end) break
      if (++lines === maxLines) { end = nl + 1; break }
      cursor = nl + 1
    }
  }
  while (end < length && end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1
  if (textOnly && length > 0 && end === 0) throw new RequestError('File is not valid UTF-8, or offset splits a UTF-8 character.')
  const bytes = buffer.subarray(0, end)
  const content = textOnly ? utf8Text(bytes) : bytes.toString('utf8')
  const eof = end === length
  return { content, truncated: !eof, offset: position, next_offset: position + end, eof, size_bytes: fileSize, kind: 'file', total_entries: 0 }
}

function utf8Text(bytes: Buffer, allowNul = false): string {
  if (!allowNul && bytes.includes(0)) throw new RequestError('File contains binary data; use a binary-aware tool instead.')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new RequestError('File is not valid UTF-8, or offset splits a UTF-8 character.') }
}

async function entries(path: string, isProtected: (entryPath: string) => boolean): Promise<readonly FileEntry[]> {
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith('.') && !isProtected(resolve(path, entry.name)))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

async function gitRoot(root: string): Promise<boolean> {
  try {
    const marker = await lstat(resolve(root, '.git'))
    return marker.isDirectory() || marker.isFile()
  } catch (error) { if (isMissing(error)) return false; throw error }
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
  return Promise.all(paths.map((path) => {
    validateCallerPath(path, true)
    return realpath(resolve(path)).catch(requestPathFailure)
  }))
}

async function nearestExisting(path: string): Promise<string> {
  let current = path
  for (;;) {
    try {
      await stat(current)
      return current
    } catch (error) {
      if (!isMissing(error)) throw error
      const parent = dirname(current)
      if (parent === current) throw error
      current = parent
    }
  }
}

export async function readEditableFile(target: string, path: string): Promise<{ bytes: Buffer; text: string }> {
  let handle: FileHandle
  try { handle = await openRegularFile(target) }
  catch (error) {
    if (error instanceof RequestError && error.kind === 'not_found') fileError('FILE_NOT_FOUND', path, 'Target file does not exist.')
    if (error instanceof RequestError && error.kind === 'invalid_argument') fileError('FILE_NOT_TEXT', path, 'Target must be a regular UTF-8 file.')
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) fileError('FILE_NOT_TEXT', path, 'Target must be a regular UTF-8 file.')
    checkTextSize(path, info.size)
    const bytes = Buffer.allocUnsafe(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    checkTextSize(path, length)
    if (length !== info.size) throw new RequestError('File changed during edit planning; retry the operation.', 'conflict')
    const content = bytes.subarray(0, length)
    try { return { bytes: content, text: utf8Text(content) } }
    catch { return fileError('FILE_NOT_TEXT', path, 'Target must be a UTF-8 text file without binary data.') }
  } finally { await handle.close() }
}

interface DirectoryListing {
  readonly key: string
  readonly names: ReadonlySet<string>
  readonly bytes: Buffer
  readonly digest: string
}

// Small bounded LRU for consecutive directory listing pages. Always re-enumerates names and types
// so a rename cannot be hidden by a coarse directory mtime or missed watcher event.
const listingCache = new Map<string, DirectoryListing>()
const MAX_CACHED_LISTINGS = 4

async function readDirectory(path: string, offset: number, startLine: number, maxLines: number, maxBytes: number,
  nulDelimited: boolean, expectedDigest: string | undefined, signal: AbortSignal | undefined, isProtected: (entryPath: string) => boolean) {
  signal?.throwIfAborted()
  const names = (await readdir(path, { withFileTypes: true }))
    .filter(entry => !isProtected(resolve(path, entry.name)))
    .map(entry => entry.name + (entry.isDirectory() ? '/' : ''))
  const cacheKey = `${pathKey(path)}\0${nulDelimited ? '1' : '0'}`
  let listing = listingCache.get(cacheKey)
  if (!listing || listing.names.size !== names.length || !names.every(name => listing?.names.has(name))) {
    const terminator = nulDelimited ? '\0' : '\n'
    const sorted = names.sort()
    const bytes = Buffer.from(sorted.length ? sorted.join(terminator) + terminator : '')
    listing = { key: cacheKey, names: new Set(sorted), bytes, digest: createHash('sha256').update(sorted.join('\0')).digest('hex') }
    listingCache.delete(cacheKey)
    if (bytes.length <= 8 * 1024 * 1024 && sorted.length <= 65536) {
      if (listingCache.size >= MAX_CACHED_LISTINGS) {
        const oldest = listingCache.keys().next().value
        if (oldest !== undefined) listingCache.delete(oldest)
      }
      listingCache.set(cacheKey, listing)
    }
  } else {
    listingCache.delete(cacheKey)
    listingCache.set(cacheKey, listing)
  }
  const { bytes, digest: directoryDigest } = listing
  if (expectedDigest !== undefined && expectedDigest !== directoryDigest) throw new RequestError('Directory contents changed; restart the listing.', 'conflict')
  signal?.throwIfAborted()
  if (offset > bytes.length) throw new RequestError('offset is beyond the end of the directory listing.')
  const delim = nulDelimited ? 0 : 10
  if (startLine > 1) {
    let line = 1
    while (offset < bytes.length && line < startLine) {
      const next = bytes.indexOf(delim, offset)
      if (next === -1) { offset = bytes.length; break }
      line += 1
      offset = next + 1
    }
  }
  let end = Math.min(bytes.length, offset + maxBytes)
  if (maxLines < Number.MAX_SAFE_INTEGER) {
    let lines = 0
    let cursor = offset
    while (cursor < end) {
      const next = bytes.indexOf(delim, cursor)
      if (next === -1 || next >= end) break
      if (++lines === maxLines) { end = next + 1; break }
      cursor = next + 1
    }
  }
  while (end < bytes.length && end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  const content = utf8Text(bytes.subarray(offset, end), nulDelimited)
  return { content, truncated: end < bytes.length, offset, next_offset: end, eof: end === bytes.length,
    size_bytes: bytes.length, kind: 'directory', total_entries: names.length, directory_digest: directoryDigest }
}
