import type { IgnoreStatus, WalkedFile, WorkspaceFiles } from './filesystem.js'
import { RequestError } from './request-error.js'
import { optionalString, range, string, strings, type ObjectValue } from './rpc-validators.js'
import { runSearch, type Match } from './search-worker.js'

const DEFAULT_GREP_MAX_BYTES_PER_FILE = 10 * 1024 * 1024
const PATH_BATCH_SIZE = 256

function ignoreStatus(statuses: ReadonlySet<IgnoreStatus>): string {
  return statuses.size > 1 ? 'mixed' : statuses.values().next().value ?? 'not_checked'
}

function wildcard(pattern: string): RegExp {
  if (Buffer.byteLength(pattern) > 4096) throw new RequestError('The glob pattern is too large.')
  // Collapse redundant consecutive `**/` and `**` runs to avoid catastrophic backtracking.
  const normalized = pattern.replaceAll('\\', '/').replace(/(?:\*\*\/)+/gu, '**/').replace(/\*{3,}/gu, '**')
  let braces = 0
  let source = normalized.includes('/') ? '^' : '^(?:.*/)?'
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]
    if (character === '*' && normalized[index + 1] === '*') {
      index += 1
      if (normalized[index + 1] === '/') {
        index += 1
        source += '(?:.*/)?'
      } else source += '.*'
    } else if (character === '*') source += '[^/]*'
    else if (character === '?') source += '[^/]'
    else if (character === '[' && normalized.indexOf(']', index + 2) !== -1) {
      const end = normalized.indexOf(']', index + 2)
      const chars = normalized.slice(index + 1, end).replace(/^!/u, '^')
      source += '(?!/)[' + chars + ']'
      index = end
    } else if (character === '{') { source += '(?:'; braces++ }
    else if (character === '}' && braces) { source += ')'; braces-- }
    else if (character === ',' && braces) source += '|'
    else source += (character ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  try { return new RegExp(source + '$', 'u') }
  catch { throw new RequestError('Invalid glob pattern.') }
}

function searchExpression(pattern: string, literal: boolean, insensitive: boolean, multiline: boolean): RegExp {
  if (Buffer.byteLength(pattern) > 4096) throw new RequestError('The grep pattern is too large.')
  try {
    return new RegExp(
      literal ? pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') : pattern,
      (insensitive ? 'iu' : 'u') + (multiline ? 'gms' : '')
    )
  } catch {
    throw new RequestError('The grep pattern is not a valid regular expression.')
  }
}

async function* filteredFiles(
  files: WorkspaceFiles,
  paths: readonly string[],
  startPath: string,
  includeHidden: boolean,
  fullAccess: boolean,
  respectIgnore: boolean,
  include: readonly RegExp[],
  exclude: readonly RegExp[],
  match: Match,
  signal: AbortSignal,
  statuses: Set<IgnoreStatus>,
  onIgnoredPath: () => void
): AsyncGenerator<WalkedFile> {
  const hasFilters = include.length > 0 || exclude.length > 0
  if (hasFilters) {
    await match({ kind: 'init', include, exclude })
  }
  let batch: WalkedFile[] = []
  const flush = async (): Promise<readonly WalkedFile[]> => {
    if (batch.length === 0) return []
    const current = batch
    batch = []
    const result = await match({ kind: 'paths', paths: current.map(file => file.relativePath) })
    return (result.matchedIndices ?? []).flatMap(index => {
      const item = current[index]
      return item === undefined ? [] : [item]
    })
  }
  for await (const file of files.walk(paths, startPath, includeHidden, fullAccess, {
    respectIgnore,
    signal,
    onIgnoreStatus: status => statuses.add(status),
    onIgnoredPath
  })) {
    signal.throwIfAborted()
    if (!hasFilters) {
      yield file
      continue
    }
    batch.push(file)
    if (batch.length >= PATH_BATCH_SIZE) {
      for (const selected of await flush()) yield selected
    }
  }
  if (hasFilters) {
    for (const selected of await flush()) yield selected
  }
}

export async function globSearch(files: WorkspaceFiles, request: ObjectValue, maxMessageBytes: number, signal: AbortSignal): Promise<ObjectValue> {
  const paths = strings(request.workspace_paths, 64)
  const fullAccess = request.full_access === true
  const rawInclude = [...strings(request.patterns), request.pattern].filter(Boolean)
  const include = rawInclude.map(value => wildcard(string(value)))
  const exclude = strings(request.exclude).filter(Boolean).map(value => wildcard(string(value)))
  if (include.length === 0) throw new RequestError('A glob pattern is required.')
  if (include.length > 256 || exclude.length > 128) throw new RequestError('Too many search patterns.')
  const maximum = range(request.max_results, 1000, 1, 10000)

  return runSearch(signal, async match => {
    const matches: string[] = []
    const reasons = new Set<string>()
    let count = 0
    let remainingBytes = maxMessageBytes - 256
    const statuses = new Set<IgnoreStatus>()
    let ignoredPath = false
    for await (const file of filteredFiles(
      files, paths, optionalString(request.path) ?? '.', request.include_hidden === true, fullAccess,
      request.include_ignored !== true, include, exclude, match, signal, statuses, () => { ignoredPath = true }
    )) {
      signal.throwIfAborted()
      if (count === maximum) { reasons.add('max_results'); break }
      remainingBytes -= Buffer.byteLength(file.absolutePath) + 8
      if (remainingBytes < 0) { reasons.add('output_bytes'); break }
      matches.push(file.absolutePath)
      count++
    }
    return {
      matches,
      count,
      truncated: reasons.size > 0,
      truncation_reasons: [...reasons],
      gitignore_status: ignoreStatus(statuses),
      gitignore_path_ignored: ignoredPath
    }
  })
}

export async function grepSearch(files: WorkspaceFiles, request: ObjectValue, maxMessageBytes: number, signal: AbortSignal): Promise<ObjectValue> {
  const paths = strings(request.workspace_paths, 64)
  const fullAccess = request.full_access === true
  const include = [...strings(request.include), request.glob].filter(Boolean).map(value => wildcard(string(value)))
  const exclude = strings(request.exclude).filter(Boolean).map(value => wildcard(string(value)))
  if (include.length > 256 || exclude.length > 128) throw new RequestError('Too many search patterns.')
  const maximum = range(request.max_results, 1000, 1, 10000)
  const maxBytes = range(request.max_bytes_per_file, DEFAULT_GREP_MAX_BYTES_PER_FILE, 4, DEFAULT_GREP_MAX_BYTES_PER_FILE)
  const mode = optionalString(request.output_mode) ?? 'content'
  if (!['content', 'files', 'count'].includes(mode)) throw new RequestError('Unknown grep output_mode.')
  const pattern = searchExpression(string(request.pattern), request.literal === true, request.case_insensitive === true, request.multiline === true)
  const context = range(request.context, 0, 0, 100)
  const before = range(request.before_context, request.before_context === 0 ? 0 : context, 0, 100)
  const after = range(request.after_context, request.after_context === 0 ? 0 : context, 0, 100)

  return runSearch(signal, async match => {
    const matches: ObjectValue[] = []
    const reasons = new Set<string>()
    let count = 0
    let remainingBytes = maxMessageBytes - 256
    const statuses = new Set<IgnoreStatus>()
    let ignoredPath = false
    for await (const file of filteredFiles(
      files, paths, optionalString(request.path) ?? '.', request.include_hidden === true, fullAccess,
      request.include_ignored !== true, include, exclude, match, signal, statuses, () => { ignoredPath = true }
    )) {
      signal.throwIfAborted()
      const path = file.absolutePath
      const options = {
        pattern, path, mode, before, after,
        invert: request.invert_match === true,
        column: request.column === true,
        limit: maximum - count,
        byteLimit: remainingBytes
      }
      let first = true
      let sentPages = false
      for await (const page of files.readValidatedFilePages(path, maxBytes, 1024 * 1024, signal)) {
        if (page.content.includes('\0')) {
          if (sentPages) await match({ kind: 'reset' })
          break
        }
        const stopped = !page.eof && (page.nextOffset === page.offset || maxBytes - page.nextOffset < 4)
        if (stopped) reasons.add('max_bytes_per_file')
        const last = page.eof || stopped
        const result = await match({ kind: 'content', options, first, last, text: page.content })
        first = false
        sentPages = !last
        if (last) {
          for (const row of result.rows) matches.push(row)
          remainingBytes -= result.bytes
          count += result.hits
          if (result.reason) reasons.add(result.reason)
          break
        }
      }
      if (reasons.has('max_results') || reasons.has('output_bytes')) break
    }
    return {
      matches,
      count,
      truncated: reasons.size > 0,
      truncation_reasons: [...reasons],
      output_mode: mode,
      gitignore_status: ignoreStatus(statuses),
      gitignore_path_ignored: ignoredPath
    }
  })
}
