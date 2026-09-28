import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export interface FileEntry {
  readonly name: string
  readonly isDirectory: boolean
}

export interface WalkedFile {
  readonly absolutePath: string
  readonly relativePath: string
}

export interface PlannedChange {
  readonly path: string
  readonly root: string
  // null when the file does not exist yet.
  readonly before: Buffer | null
  readonly after: Buffer
  readonly replacements: number
}

export class WorkspaceFiles {
  readonly #parent: Promise<string>

  constructor(readonly allowedParent: string) {
    this.#parent = realpath(allowedParent)
  }

  async validateRoots(paths: readonly string[], createIfMissing = false): Promise<{ readonly paths: readonly string[]; readonly created: boolean }> {
    const parent = await this.#parent
    const roots: string[] = []
    let created = false
    for (const value of paths) {
      const candidate = resolve(isAbsolute(value) ? value : resolve(parent, value))
      if (!inside(parent, candidate)) throw new Error('Workspace path is outside the allowed parent.')
      if (createIfMissing) {
        try {
          await stat(candidate)
        } catch (error) {
          if (!missing(error)) throw error
          await mkdir(candidate, { recursive: true })
          created = true
        }
      }
      const root = await realpath(candidate)
      if (!inside(parent, root) || !(await stat(root)).isDirectory()) throw new Error('Workspace path is invalid.')
      roots.push(root)
    }
    if (roots.length === 0) throw new Error('At least one Workspace path is required.')
    return { paths: roots, created }
  }

  async read(paths: readonly string[], path: string, fullAccess: boolean, maxBytes = 1048576,
    options: { readonly startLine?: number; readonly maxLines?: number; readonly offset?: number; readonly textOnly?: boolean; readonly signal?: AbortSignal } = {}
  ): Promise<{ readonly content: string; readonly truncated: boolean; readonly offset: number; readonly next_offset: number; readonly eof: boolean; readonly size_bytes: number }> {
    const startLine = options.startLine ?? 1
    const maxLines = options.maxLines ?? Number.MAX_SAFE_INTEGER
    let position = options.offset ?? 0
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > 10485760) throw new Error('max_bytes must be between 4 and 10485760.')
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(maxLines) || maxLines < 1) throw new Error('Line numbers and limits must be positive integers.')
    if (!Number.isSafeInteger(position) || position < 0) throw new Error('offset must be a non-negative safe integer.')
    if (position !== 0 && startLine !== 1) throw new Error('Use start_line or offset, not both.')
    options.signal?.throwIfAborted()
    const handle = await open(await this.existing(paths, path, fullAccess), 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new Error('Read path must be a regular file.')
      if (position > info.size) throw new Error('offset is beyond the end of the file.')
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
      if (options.textOnly && length > 0 && end === 0) throw new Error('File is not valid UTF-8, or offset splits a UTF-8 character.')
      const bytes = buffer.subarray(0, end)
      const content = options.textOnly ? utf8Text(bytes) : bytes.toString('utf8')
      const eof = end === length
      return { content, truncated: !eof, offset: position, next_offset: position + end, eof, size_bytes: info.size }
    } finally {
      await handle.close()
    }
  }

  async viewImage(paths: readonly string[], path: string, fullAccess: boolean): Promise<{ readonly data: string; readonly media_type: string }> {
    const handle = await open(await this.existing(paths, path, fullAccess), 'r')
    try {
      const maximum = 5 * 1024 * 1024
      const info = await handle.stat()
      if (!info.isFile()) throw new Error('Image path must be a regular file.')
      if (info.size > maximum) throw new Error('Image exceeds the 5 MiB limit.')
      const buffer = Buffer.alloc(maximum + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      if (offset > maximum) throw new Error('Image exceeds the 5 MiB limit.')
      const bytes = buffer.subarray(0, offset)
      const mediaType = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
        : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg'
        : ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ? 'image/gif'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null
      if (mediaType === null) throw new Error('Unsupported image format. Expected PNG, JPEG, GIF or WebP.')
      return { data: bytes.toString('base64'), media_type: mediaType }
    } finally {
      await handle.close()
    }
  }

  // Returns the change to be made instead of making it: the caller records the exact before/after
  // bytes in the file history first, because after the write the before bytes are unrecoverable.
  // `before` is the raw bytes so history can restore the exact original file.
  async planWrite(paths: readonly string[], path: string, content: string, fullAccess: boolean): Promise<PlannedChange> {
    const target = await this.target(paths, path, fullAccess)
    await mkdir(dirname(target), { recursive: true })
    const confirmed = await this.canonical(paths, path, fullAccess)
    return {
      path: confirmed,
      root: await this.root(paths, confirmed, fullAccess),
      before: await readIfExists(confirmed),
      after: Buffer.from(content, 'utf8'),
      replacements: 0
    }
  }

  async planEdit(paths: readonly string[], path: string, oldText: string, newText: string, replaceAll: boolean, fullAccess: boolean): Promise<PlannedChange> {
    const target = await this.existing(paths, path, fullAccess)
    const before = await readFile(target)
    const source = utf8Text(before)
    if (oldText.length === 0) throw new Error('old_string must not be empty.')
    let count = 0
    for (let at = source.indexOf(oldText); at !== -1; at = source.indexOf(oldText, at + oldText.length)) count += 1
    if (count === 0) throw new Error('old_string was not found.')
    if (!replaceAll && count !== 1) throw new Error(`old_string matches ${count} locations. Include more context or set replace_all.`)
    const updated = replaceAll ? source.replaceAll(oldText, () => newText) : source.replace(oldText, () => newText)
    return {
      path: target,
      root: await this.root(paths, target, fullAccess),
      before,
      after: Buffer.from(updated, 'utf8'),
      replacements: replaceAll ? count : 1
    }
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
    } catch {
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
    if (!(await stat(target)).isDirectory()) throw new Error('Browse path is not a directory.')
    return { path: target, entries: await entries(target) }
  }

  async browseParent(path: string): Promise<{ readonly parent: string; readonly path: string; readonly entries: readonly FileEntry[] }> {
    const parent = await this.#parent
    const target = await realpath(resolve(parent, path || '.'))
    if (!inside(parent, target) || !(await stat(target)).isDirectory()) throw new Error('Browse path is outside the allowed parent.')
    return { parent, path: relative(parent, target).replaceAll(sep, '/'), entries: await entries(target) }
  }

  async *walk(paths: readonly string[], path: string, includeHidden: boolean, fullAccess: boolean): AsyncGenerator<WalkedFile> {
    const roots = fullAccess && isAbsolute(path) ? [resolve(path)] : (await this.validateRoots(paths)).paths
    const selected = !fullAccess && isAbsolute(path) ? roots.filter((root) => inside(root, resolve(path))) : roots
    if (selected.length === 0) throw new Error('Path escapes the Workspace.')
    for (const root of selected) {
      const start = await this.existing([root], path || '.', fullAccess)
      if (!fullAccess && !inside(root, start)) continue
      yield* walk(root, start, includeHidden)
    }
  }

  async existing(paths: readonly string[], path: string, fullAccess = false): Promise<string> {
    const roots = fullAccess ? await rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
    const candidate = await realpath(resolvePath(roots, path))
    if (!fullAccess && !roots.some((root) => inside(root, candidate))) throw new Error('Path escapes the Workspace.')
    return candidate
  }

  async target(paths: readonly string[], path: string, fullAccess = false): Promise<string> {
    const roots = fullAccess ? await rootsForFullAccess(paths) : (await this.validateRoots(paths)).paths
    const candidate = resolvePath(roots, path)
    const resolvedParent = await realpath(await nearestExisting(dirname(candidate)))
    if (!fullAccess && !roots.some((root) => inside(root, resolvedParent))) throw new Error('Path escapes the Workspace.')
    return candidate
  }
}

// Workspace files are written through this so a crash cannot leave a half-written file: the failure
// mode is "the write did not happen", not "the file is corrupt". On Windows a rename over a file
// held open by another process fails, which lands in that same safe case. Callers must have
// validated the path through WorkspaceFiles first; this function does no containment checking.
export async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    const mode = await stat(path).then((info) => info.mode, (error: unknown) => { if (!missing(error)) throw error; return undefined })
    await writeFile(temporary, bytes)
    if (mode !== undefined) await chmod(temporary, mode)
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

function utf8Text(bytes: Buffer): string {
  if (bytes.includes(0)) throw new Error('File contains binary data; use a binary-aware tool instead.')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new Error('File is not valid UTF-8, or offset splits a UTF-8 character.') }
}

async function entries(path: string): Promise<readonly FileEntry[]> {
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

async function* walk(root: string, path: string, includeHidden: boolean): AsyncGenerator<WalkedFile> {
  const info = await stat(path)
  if (info.isFile()) {
    yield { absolutePath: path, relativePath: relative(root, path).replaceAll(sep, '/') }
    return
  }
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
    if ((!includeHidden && entry.name.startsWith('.')) || entry.isSymbolicLink()) continue
    const child = resolve(path, entry.name)
    if (entry.isDirectory()) yield* walk(root, child, includeHidden)
    else if (entry.isFile()) yield { absolutePath: child, relativePath: relative(root, child).replaceAll(sep, '/') }
  }
}

function resolvePath(roots: readonly string[], path: string): string {
  const primary = roots[0]
  if (primary === undefined) throw new Error('Workspace root is missing.')
  return isAbsolute(path) ? resolve(path) : resolve(primary, path)
}

async function rootsForFullAccess(paths: readonly string[]): Promise<readonly string[]> {
  if (paths.length === 0) throw new Error('At least one Workspace path is required.')
  return Promise.all(paths.map((path) => realpath(resolve(path))))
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

async function readIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}
