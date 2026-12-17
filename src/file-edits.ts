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
