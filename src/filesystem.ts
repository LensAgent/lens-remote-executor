import { mkdir, open, readFile, readdir, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export interface FileEntry {
  readonly name: string
  readonly isDirectory: boolean
}

export interface WalkedFile {
  readonly absolutePath: string
  readonly relativePath: string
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

  async read(paths: readonly string[], path: string, fullAccess: boolean, maxBytes = 1048576): Promise<{ readonly content: string; readonly truncated: boolean }> {
    const handle = await open(await this.existing(paths, path, fullAccess), 'r')
    try {
      const buffer = Buffer.alloc(maxBytes + 1)
      let offset = 0
      while (offset < buffer.byteLength) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, null)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return { content: buffer.subarray(0, Math.min(offset, maxBytes)).toString('utf8'), truncated: offset > maxBytes }
    } finally {
      await handle.close()
    }
  }

  async write(paths: readonly string[], path: string, content: string, fullAccess: boolean): Promise<{ readonly path: string; readonly bytes: number; readonly previousExisted: boolean; readonly previousContent: string }> {
    const target = await this.target(paths, path, fullAccess)
    await mkdir(dirname(target), { recursive: true })
    const confirmed = await this.target(paths, path, fullAccess)
    const previous = await readIfExists(confirmed)
    await writeFile(confirmed, content, 'utf8')
    return { path: confirmed, bytes: Buffer.byteLength(content), previousExisted: previous.existed, previousContent: previous.content }
  }

  async edit(paths: readonly string[], path: string, oldText: string, newText: string, replaceAll: boolean, fullAccess: boolean): Promise<{ readonly path: string; readonly replacements: number; readonly bytes: number; readonly previousContent: string }> {
    const target = await this.existing(paths, path, fullAccess)
    const source = await readFile(target, 'utf8')
    const count = source.split(oldText).length - 1
    if (count === 0) throw new Error('old_string was not found.')
    if (!replaceAll && count !== 1) throw new Error('old_string is not unique.')
    const updated = replaceAll ? source.replaceAll(oldText, newText) : source.replace(oldText, newText)
    await writeFile(await this.existing(paths, path, fullAccess), updated, 'utf8')
    return { path: target, replacements: replaceAll ? count : 1, bytes: Buffer.byteLength(updated), previousContent: source }
  }

  // Reads every file under the Workspace root(s) as UTF-8 text, for diffing before/after a
  // terminal_command_run or git_run Call (neither of which is limited to touching only files it
  // was told about). Hidden entries and symlinks are excluded, matching walk()'s defaults.
  // Files are skipped (not read) once maxFiles is reached or a single file exceeds maxFileBytes;
  // either case sets truncated so the caller can flag the recorded snapshot as incomplete.
  async snapshotTree(paths: readonly string[], path: string, fullAccess: boolean, maxFiles: number, maxFileBytes: number): Promise<{ readonly files: ReadonlyMap<string, string>; readonly truncated: boolean }> {
    const files = new Map<string, string>()
    let truncated = false
    for await (const file of this.walk(paths, path, false, fullAccess)) {
      if (files.size >= maxFiles) {
        truncated = true
        break
      }
      try {
        const info = await stat(file.absolutePath)
        if (!info.isFile() || info.size > maxFileBytes) {
          truncated = true
          continue
        }
        files.set(file.relativePath, await readFile(file.absolutePath, 'utf8'))
      } catch {
        truncated = true
      }
    }
    return { files, truncated }
  }

  // Used to revert a write_file/terminal_command_run/git_run Call that created a file that did
  // not exist before. Deleting an already-missing path is not an error: revert should be safe to
  // retry.
  async delete(paths: readonly string[], path: string, fullAccess: boolean): Promise<{ readonly path: string; readonly existed: boolean }> {
    const target = await this.target(paths, path, fullAccess)
    try {
      await unlink(target)
      return { path: target, existed: true }
    } catch (error) {
      if (missing(error)) return { path: target, existed: false }
      throw error
    }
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

async function readIfExists(path: string): Promise<{ readonly existed: boolean; readonly content: string }> {
  try {
    return { existed: true, content: await readFile(path, 'utf8') }
  } catch (error) {
    if (missing(error)) return { existed: false, content: '' }
    throw error
  }
}
