export interface PdfTextItem {
  readonly str: string
  readonly transform: readonly number[]
  readonly width: number
  readonly height: number
}

export interface PdfTable {
  readonly rows: readonly { cells: readonly string[] }[]
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly warnings: readonly string[]
}

interface Fragment { text: string; x: number; y: number; right: number; height: number }

/** Conservative alignment heuristic, not a reconstruction of PDF semantic cells.
 * Coordinates are unrotated PDF user-space units, origin at bottom left.
 */
export function pdfTables(items: readonly PdfTextItem[]): readonly PdfTable[] {
  if (items.length > 20000) return []
  const fragments: Fragment[] = items.filter(item => item.str.trim() && (item.transform[0] ?? 0) > 0 && Math.abs(item.transform[1] ?? NaN) < 0.01 && Math.abs(item.transform[2] ?? NaN) < 0.01)
    .map(item => ({ text: item.str.trim(), x: item.transform[4] ?? NaN, y: item.transform[5] ?? NaN, right: (item.transform[4] ?? NaN) + item.width, height: Math.max(1, Math.abs(item.height)) }))
    .filter(item => [item.x, item.y, item.right, item.height].every(Number.isFinite))
    .sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: Fragment[][] = []
  for (const fragment of fragments) {
    const last = lines.at(-1)
    const anchor = last?.[0]
    if (last && anchor && Math.abs(anchor.y - fragment.y) <= Math.min(anchor.height, fragment.height) * 0.3) last.push(fragment)
    else lines.push([fragment])
  }
  const rows = lines.map(line => {
    const cells: Fragment[] = []
    for (const fragment of line.sort((a, b) => a.x - b.x)) {
      const last = cells.at(-1)
      if (last && fragment.x - last.right < Math.max(8, fragment.height)) {
        last.text += (fragment.x - last.right > 1 ? ' ' : '') + fragment.text
        last.right = Math.max(last.right, fragment.right)
      } else cells.push({ ...fragment })
    }
    return cells
  })
  const tables: PdfTable[] = []
  let group: Fragment[][] = []
  const flush = (): void => {
    if (group.length >= 3) {
      const all = group.flat()
      const x = Math.min(...all.map(cell => cell.x))
      const y = Math.min(...all.map(cell => cell.y))
      tables.push({ rows: group.map(row => ({ cells: row.map(cell => cell.text) })), x, y,
        width: Math.max(...all.map(cell => cell.right)) - x,
        height: Math.max(...all.map(cell => cell.y + cell.height)) - y,
        warnings: ['HEURISTIC_COLUMN_ALIGNMENT_VERIFY_AGAINST_PDF', 'MERGED_CELLS_AND_CROSS_PAGE_TABLES_NOT_RECONSTRUCTED'] })
    }
    group = []
  }
  for (const row of rows) {
    const previous = group.at(-1)
    const reference = group[0]
    const prior = previous?.[0]
    const first = row[0]
    const matches = reference && prior && first && row.length === reference.length && row.every((cell, index) => {
      const anchor = reference[index]
      if (!anchor) return false
      const tolerance = Math.max(5, cell.height)
      return Math.abs(cell.x - anchor.x) <= tolerance || Math.abs(cell.right - anchor.right) <= tolerance
    }) && prior.y - first.y <= Math.max(prior.height, first.height) * 3
    if (!matches) flush()
    if (row.length >= 2 && row.length <= 30) group.push(row)
  }
  flush()
  return tables.slice(0, 20)
}
