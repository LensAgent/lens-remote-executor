import { randomUUID } from 'node:crypto'
import { lstatSync, renameSync, type BigIntStats } from 'node:fs'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'

export interface Replacement {
  readonly path: string
  readonly temporary: string
  readonly expected: BigIntStats
  readonly current: () => boolean
}

export async function unchanged(replacement: Replacement): Promise<boolean> {
  if (!replacement.current()) return false
  let actual: BigIntStats
  try { actual = await lstat(replacement.path, { bigint: true }) }
  catch (error) { if (missing(error)) return false; throw error }
  return replacement.current() && matches(actual, replacement.expected)
}

function matches(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.isFile() && !actual.isSymbolicLink()
    && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size
    && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs
}

/** No await between the final activity/file checks and rename: process-owned activity cannot interleave. */
export function publishReplacement(replacement: Replacement): boolean {
  if (!replacement.current()) return false
  let actual: BigIntStats
  try { actual = lstatSync(replacement.path, { bigint: true }) }
  catch (error) { if (missing(error)) return false; throw error }
  if (!matches(actual, replacement.expected) || !replacement.current()) return false
  renameSync(replacement.temporary, replacement.path)
  return true
}

/** Build outside the writer queue; publication must recheck activity and the original file. */
export async function rewriteStorageFile(
  path: string,
  current: () => boolean,
  build: (input: FileHandle, output: FileHandle) => Promise<boolean>,
  publish: (replacement: Replacement) => boolean | Promise<boolean> = publishReplacement
): Promise<boolean> {
  if (!current()) return false
  let input: FileHandle
  try {
    const entry = await lstat(path)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Storage maintenance requires a regular file.')
    input = await open(path, 'r')
  } catch (error) { if (missing(error)) return true; throw error }
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const expected = await input.stat({ bigint: true })
    const output = await open(temporary, 'wx', 0o600)
    let changed: boolean
    try {
      changed = await build(input, output)
      if (changed && current()) await output.sync()
    } finally { await output.close() }
    await input.close()
    if (!changed) return true
    return current() && await publish({ path, temporary, expected, current })
  } finally {
    await input.close()
    await unlink(temporary).catch((error: unknown) => { if (!missing(error)) throw error })
  }
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
