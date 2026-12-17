export const fileTextLimit = 8 * 1024 * 1024

export interface FileEdit {
  readonly old_string: string
  readonly new_string: string
  readonly replace_all: boolean
}

export class FileOperationError extends Error {
  constructor(readonly details: Readonly<Record<string, unknown>> & { readonly code: string; readonly path: string; readonly message: string }) {
    super(details.message)
  }
}

export function fileError(code: string, path: string, message: string, details: Readonly<Record<string, unknown>> = {}): never {
  throw new FileOperationError({ ...details, code, path, message })
}

export function checkTextSize(path: string, bytes: number): void {
  if (bytes > fileTextLimit) fileError('FILE_TOO_LARGE', path, 'File or edit input exceeds 8 MiB.')
}

export function literalEdits(path: string, source: string, edits: readonly FileEdit[]): string {
  let updated = source
  for (const [edit_index, edit] of edits.entries()) {
    if (edit.old_string.length === 0) fileError('EDIT_INVALID', path, 'old_string must not be empty.', { edit_index })
    const oldText = edit.old_string.replaceAll('\r\n', '\n')
    const newText = edit.new_string.replaceAll('\r\n', '\n')
    if (oldText === newText) fileError('EDIT_INVALID', path, 'new_string must differ from old_string.', { edit_index })
    const view = updated.replaceAll('\r\n', '\n')
    const positions: number[] = []
    let match_count = 0
    for (let at = view.indexOf(oldText); at !== -1; at = view.indexOf(oldText, at + oldText.length)) {
      match_count += 1
      if (positions.length < 5) positions.push(at)
    }
    if (match_count === 0) fileError('EDIT_NOT_FOUND', path, 'old_string was not found.', { edit_index, match_count })
    if (!edit.replace_all && match_count !== 1) {
      fileError('EDIT_AMBIGUOUS', path, `old_string matches ${match_count} locations; include more context.`, {
        edit_index, match_count, candidates: positions.map(at => ({ line: view.slice(0, at).split('\n').length, snippet: view.slice(at, at + 256) }))
      })
    }
    // Bound replace_all before constructing the output, even for a one-character needle.
    checkTextSize(path, Buffer.byteLength(view) + match_count * (Buffer.byteLength(newText) - Buffer.byteLength(oldText)))
    if (view === updated || (!oldText.includes('\n') && !oldText.includes('\r') && !newText.includes('\n'))) {
      const replacement = updated.includes('\n') ? newText : edit.new_string
      updated = updated.replaceAll(oldText, () => replacement)
    } else {
      updated = replaceWithOriginalEndings(updated, view, oldText, newText)
    }
    if (source.startsWith('\uFEFF') && !updated.startsWith('\uFEFF')) updated = '\uFEFF' + updated
    checkTextSize(path, Buffer.byteLength(updated))
  }
  return updated
}

// Map forward-only matches back to the original text, leaving unrelated mixed endings intact.
function replaceWithOriginalEndings(source: string, view: string, oldText: string, newText: string): string {
  let skipped = 0
  let nextPair = source.indexOf('\r\n')
  const originalOffset = (offset: number): number => {
    while (nextPair !== -1 && nextPair < offset + skipped) {
      skipped++
      nextPair = source.indexOf('\r\n', nextPair + 2)
    }
    return offset + skipped
  }
  const crlfText = newText.replaceAll('\n', '\r\n')
  let result = ''
  let previous = 0
  let newline = -1
  let replacement = newText
  for (let at = view.indexOf(oldText); at !== -1; at = view.indexOf(oldText, at + oldText.length)) {
    const start = originalOffset(at)
    if (newline < start) {
      newline = source.indexOf('\n', start)
      const nearby = newline < 0 ? source.lastIndexOf('\n') : newline
      replacement = source[nearby - 1] === '\r' ? crlfText : newText
      if (newline < 0) newline = source.length
    }
    result += source.slice(previous, start) + replacement
    previous = originalOffset(at + oldText.length)
  }
  return result + source.slice(previous)
}

interface Line { readonly text: string; readonly ending: string; readonly start: number; readonly end: number }
interface PatchLine { readonly prefix: string; readonly text: string }
interface Hunk { readonly anchor: string | null; readonly lines: PatchLine[]; eof: boolean }

export function contextualPatch(path: string, source: string, patch: string): { readonly content: string; readonly hunks: number } {
  checkTextSize(path, Buffer.byteLength(patch))
  const hunks: Hunk[] = []
  const input = patch.split(/\r?\n/u)
  if (input.at(-1) === '') input.pop()
  let current: Hunk | undefined
  for (const line of input) {
    if (line === '@@' || line.startsWith('@@ ')) {
      const anchor = line === '@@' ? null : line.slice(3)
      if (anchor === '' || hunks.length === 128) fileError('PATCH_INVALID', path, 'Expected a nonempty anchor and at most 128 hunks.')
      current = { anchor, lines: [], eof: false }
      hunks.push(current)
    } else if (line === '*** End of File') {
      if (current === undefined || current.eof) fileError('PATCH_INVALID', path, 'Unexpected End of File marker.')
      current.eof = true
    } else {
      if (current === undefined || current.eof || ![' ', '+', '-'].includes(line[0] ?? '')) {
        fileError('PATCH_INVALID', path, 'Supply update hunks starting with @@; every body line requires a space, +, or - prefix.')
      }
      current.lines.push({ prefix: line.slice(0, 1), text: line.slice(1) })
    }
  }
  if (hunks.length === 0 || hunks.some(hunk => hunk.lines.length === 0)) fileError('PATCH_INVALID', path, 'A patch must contain nonempty update hunks.')
  const original: Line[] = []
  for (const match of source.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/gu)) {
    if (match[0].length === 0) continue
    original.push({ text: match[1] ?? '', ending: match[2] ?? '', start: match.index, end: match.index + match[0].length })
  }
  const changes = hunks.map((hunk, hunk_index) => {
    const old = hunk.lines.filter(line => line.prefix !== '+').map(line => line.text)
    let from = 0
    if (hunk.anchor !== null) {
      const anchors = original.flatMap((line, index) => line.text === hunk.anchor ? [index] : [])
      if (anchors.length !== 1) patchMatchError(path, hunk_index, anchors, original, 'anchor')
      from = (anchors[0] ?? -1) + 1
    }
    const matches: number[] = []
    if (old.length === 0) {
      if (original.length !== 0 || hunks.length !== 1 || hunk.anchor !== null) {
        fileError('PATCH_INVALID', path, 'Pure additions require an empty file and exactly one unanchored hunk.', { hunk_index })
      }
      matches.push(0)
    } else {
      for (let start = from; start + old.length <= original.length; start += 1) {
        if (hunk.eof && start + old.length !== original.length) continue
        if (old.every((text, offset) => original[start + offset]?.text === text)) matches.push(start)
      }
    }
    if (matches.length !== 1) patchMatchError(path, hunk_index, matches, original, 'old content')
    const start = matches[0] ?? 0
    const end = start + old.length
    const nearby = original.slice(start, end).find(line => line.ending !== '')?.ending
      ?? original[start - 1]?.ending ?? original[end]?.ending
    const ending = nearby || '\n'
    let oldIndex = start
    const replacement: { text: string; ending: string }[] = []
    for (const line of hunk.lines) {
      if (line.prefix === '+') replacement.push({ text: line.text, ending })
      else {
        if (line.prefix === ' ') replacement.push({ text: line.text, ending: original[oldIndex]?.ending ?? ending })
        oldIndex += 1
      }
    }
    for (const [index, line] of replacement.entries()) {
      if (index < replacement.length - 1 && line.ending === '') line.ending = ending
    }
    const last = replacement.at(-1)
    if (last !== undefined && original.length > 0 && end === original.length && original.at(-1)?.ending === '') last.ending = ''
    return { start: original[start]?.start ?? source.length, end: end > start ? original[end - 1]?.end ?? source.length : source.length,
      content: replacement.map(line => line.text + line.ending).join(''), hunk_index }
  }).sort((left, right) => left.start - right.start)
  for (let index = 1; index < changes.length; index += 1) {
    const previous = changes[index - 1]
    const currentChange = changes[index]
    if (previous !== undefined && currentChange !== undefined && previous.end > currentChange.start) {
      fileError('PATCH_OVERLAP', path, 'Hunk match intervals overlap; combine the hunks.', { hunk_index: currentChange.hunk_index })
    }
  }
  let content = source
  for (const change of changes.toReversed()) content = content.slice(0, change.start) + change.content + content.slice(change.end)
  checkTextSize(path, Buffer.byteLength(content))
  return { content, hunks: hunks.length }
}

function patchMatchError(path: string, hunk_index: number, matches: readonly number[], lines: readonly Line[], subject: string): never {
  fileError(matches.length === 0 ? 'PATCH_NOT_FOUND' : 'PATCH_AMBIGUOUS', path, `${subject} matches ${matches.length} locations; include unique exact context.`, {
    hunk_index, match_count: matches.length, candidates: matches.slice(0, 5).map(index => ({ line: index + 1, snippet: lines[index]?.text.slice(0, 256) ?? '' }))
  })
}
