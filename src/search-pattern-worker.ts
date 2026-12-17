import { parentPort } from 'node:worker_threads'
import type { MatchRequest, SearchOptions, SearchResult } from './search-worker.js'

// One Worker serves one search, receiving ordered UTF-8 pages for one file at a time.
class FileSearch {
  readonly options: SearchOptions
  readonly result: SearchResult = { hits: 0, rows: [], bytes: 0 }
  readonly previous: { line: number; text: string }[] = []
  line = 0
  after = 0
  carry = ''

  constructor(options: SearchOptions) { this.options = options }

  append(row: SearchResult['rows'][number]): void {
    const size = Buffer.byteLength(row.path) + Buffer.byteLength(row.text ?? '') + 64
    if (this.result.bytes + size > this.options.byteLimit) {
      this.result.reason = 'output_bytes'
      return
    }
    this.result.rows.push(row)
    this.result.bytes += size
  }

  visit(text: string, column: number): void {
    const { invert, mode, path, limit, before, after } = this.options
    const selected = (column >= 0) !== invert
    this.line++
    if (selected) {
      if (mode !== 'content') { this.result.hits++; return }
      if (this.result.hits === limit) { this.result.reason = 'max_results'; return }
      for (const prior of this.previous) {
        this.append({ path, ...prior, context: true })
        if (this.result.reason) return
      }
      this.previous.length = 0
      this.append({ path, text, line: this.line, ...(this.options.column && column >= 0 ? { column: column + 1 } : {}) })
      if (!this.result.reason) this.result.hits++
      this.after = after
    } else if (mode === 'content' && this.after > 0) {
      this.append({ path, text, line: this.line, context: true })
      this.after--
    } else if (mode === 'content' && before) {
      this.previous.push({ line: this.line, text })
      if (this.previous.length > before) this.previous.shift()
    }
  }

  page(text: string, last: boolean): SearchResult {
    const { pattern, mode, path, limit } = this.options
    const { result } = this
    if (!result.reason && !(mode === 'files' && result.hits)) {
      this.carry += text
      // Arbitrary multiline expressions can depend on the final byte. Ordinary searches
      // only retain an incomplete line and the requested leading context between pages.
      if (last || !pattern.multiline) {
        const source = this.carry
        const spans = pattern.multiline ? source.matchAll(pattern) : null
        let span = spans?.next().value
        let start = 0
        while (start < source.length) {
          const newline = source.indexOf('\n', start)
          if (newline === -1 && !last) break
          const end = newline === -1 ? source.length : newline
          const line = source.slice(start, end > start && source[end - 1] === '\r' ? end - 1 : end)
          let column = -1
          if (spans) {
            while (span && span.index + Math.max(1, span[0].length) <= start) span = spans.next().value
            if (span && span.index <= end) column = Math.max(span.index - start, 0)
          } else column = line.search(pattern)
          this.visit(line, column)
          start = end + 1
          if (this.result.reason || (mode === 'files' && result.hits)) break
        }
        this.carry = source.slice(start)
      }
    }
    if (!last) return { hits: 0, rows: [], bytes: 0 }
    if (mode !== 'content' && result.hits > 0) {
      if (!limit) result.reason = 'max_results'
      else this.append({ path, ...(mode === 'count' ? { count: result.hits } : {}) })
      result.hits = result.rows.length
    }
    return result
  }
}

let current: FileSearch | undefined
parentPort?.on('message', (request: MatchRequest) => {
  if (request.kind === 'path') {
    const { include, exclude, path } = request
    const selected = (!include.length || include.some(pattern => pattern.test(path))) && !exclude.some(pattern => pattern.test(path))
    parentPort?.postMessage({ hits: Number(selected), rows: [], bytes: 0 })
    return
  }
  if (request.first) current = new FileSearch(request.options)
  if (!current) throw new Error('Missing initial search page.')
  parentPort?.postMessage(current.page(request.text, request.last))
  if (request.last) current = undefined
})
