import { checkTextSize, fileError } from './file-edits.js'

interface Hunk {
  anchors: string[]
  lines: string[]
  eof: boolean
}

export interface PatchSection {
  path: string
  operation: 'add' | 'delete' | 'update' | 'move'
  moveTo: string
  content: string
  hunks: Hunk[]
}

export function parsePatch(patch: string): PatchSection[] {
  checkTextSize('', Buffer.byteLength(patch))
  const lines = patch.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch' || !lines.length || patch.includes('\0')) {
    fileError('PATCH_INVALID', '', 'Expected one or more file operations between *** Begin Patch and *** End Patch.')
  }
  const sections: PatchSection[] = []
  let i = 0
  while (i < lines.length) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(lines[i++] ?? '')
    const path = header?.[2]?.trim()
    if (!path || !header || sections.length >= 128) fileError('PATCH_INVALID', '', 'Expected Add, Update or Delete File with a path. Maximum 128 sections.')
    const section: PatchSection = { path, operation: 'update', moveTo: '', content: '', hunks: [] }
    sections.push(section)
    if (header[1] === 'Delete') {
      section.operation = 'delete'
    } else if (header[1] === 'Add') {
      section.operation = 'add'
      const added: string[] = []
      while (lines[i]?.startsWith('+')) added.push((lines[i++] ?? '').slice(1))
      section.content = added.length > 0 ? added.join('\n') + '\n' : ''
    } else {
      if (lines[i]?.startsWith('*** Move to: ')) {
        section.operation = 'move'
        section.moveTo = (lines[i++] ?? '').slice('*** Move to: '.length).trim()
        if (!section.moveTo) fileError('PATCH_INVALID', path, 'Move requires a destination path.')
      }
      while (i < lines.length && !lines[i]?.startsWith('*** ')) {
        const hunk: Hunk = { anchors: [], lines: [], eof: false }
        while (lines[i] === '@@' || lines[i]?.startsWith('@@ ')) {
          const marker = lines[i++] ?? ''
          if (marker !== '@@') hunk.anchors.push(marker.slice(3))
        }
        while (i < lines.length && /^[ +-]/u.test(lines[i] ?? '')) hunk.lines.push(lines[i++] ?? '')
        if (!hunk.lines.some(line => line[0] !== ' ') || section.hunks.length >= 128) {
          fileError('PATCH_INVALID', path, 'Expected a +/- change and space-prefixed context. Maximum 128 hunks per file.')
        }
        if (lines[i] === '*** End of File') { hunk.eof = true; i++ }
        section.hunks.push(hunk)
      }
      if (!section.hunks.length && !section.moveTo) fileError('PATCH_INVALID', path, 'Update requires at least one hunk.')
    }
  }
  return sections
}

const normalizers: readonly ((s: string) => string)[] = [
  (s: string) => s,
  (s: string) => s.trimEnd(),
  (s: string) => s.trim()
]

// Prefer exact matches. With a whitespace fallback, preserve all unchanged lines verbatim.
function locate(path: string, lines: readonly string[], normalizedCache: (readonly string[] | undefined)[],
  expected: readonly string[], from: number, eof: boolean, hunk_index: number): number {
  for (let pass = 0; pass < normalizers.length; pass++) {
    const normalize = normalizers[pass]
    if (normalize === undefined) continue
    const haystack = normalizedCache[pass] ?? (normalizedCache[pass] = pass === 0 ? lines : lines.map(normalize))
    const wanted = expected.map(normalize)
    const last = haystack.length - wanted.length
    let found = -1
    for (let index = eof ? Math.max(from, last) : from; index <= last; index++) {
      let matched = true
      for (let offset = 0; offset < wanted.length; offset++) {
        if (haystack[index + offset] !== wanted[offset]) { matched = false; break }
      }
      if (!matched) continue
      if (found >= 0) fileError('PATCH_AMBIGUOUS', path, 'Multiple matches. Supply a unique anchor or more context.', {
        hunk_index, candidates: [found, index].map(i => ({ line: i + 1, snippet: lines[i]?.slice(0, 256) }))
      })
      found = index
    }
    if (found >= 0) return found
  }
  return fileError('PATCH_NOT_FOUND', path, 'Patch context or anchor did not match.', { hunk_index })
}

export function applyHunks(section: PatchSection, source: string): string {
  if (!section.hunks.length) return source
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
  const lines = source.slice(bom.length).split(/(\r\n|\n|\r)/u)
  if (lines.at(-1) === '') lines.pop()
  const text = lines.filter((_, i) => i % 2 === 0)
  const normalizedCache: (readonly string[] | undefined)[] = [undefined, undefined, undefined]
  const out: string[] = []
  let consumed = 0
  for (const [index, hunk] of section.hunks.entries()) {
    let from = consumed
    for (const anchor of hunk.anchors) from = locate(section.path, text, normalizedCache, [anchor], from, false, index) + 1
    const old = hunk.lines.filter(line => line[0] !== '+').map(line => line.slice(1))
    const start = old.length ? locate(section.path, text, normalizedCache, old, from, hunk.eof, index)
      : hunk.anchors.length && !hunk.eof ? from : text.length
    const ending = lines[start * 2 + 1] ?? lines[start * 2 - 1] ?? lines[start * 2 - 3] ?? '\n'
    out.push(lines.slice(consumed * 2, start * 2).join(''))
    if (!old.length && start === text.length && lines.length % 2 === 1) out.push(ending)
    consumed = start
    for (const line of hunk.lines) {
      if (line[0] === '+') {
        out.push(line.slice(1) + ending)
      } else {
        if (line[0] === ' ') out.push((text[consumed] ?? '') + (lines[consumed * 2 + 1] ?? ending))
        consumed++
      }
    }
  }
  out.push(lines.slice(consumed * 2).join(''))
  let content = out.join('')
  if (text.length && lines.length % 2 === 1) content = content.replace(/(?:\r\n|\r|\n)$/u, '')
  checkTextSize(section.path, Buffer.byteLength(bom + content))
  return bom + content
}
