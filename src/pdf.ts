import { RequestError } from './request-error.js'
import { Worker } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PdfTable } from './pdf-tables.js'

export interface PdfResult {
  readonly file_hash: string
  readonly page_count: number
  readonly pages: readonly { page: number; text: string; warnings: readonly string[]; tables: readonly PdfTable[] }[]
  readonly truncated: boolean
  readonly next_page: number
}

// Only bytes cross the worker boundary. The parser never receives an authorized
// Workspace filesystem path or URL. PDF actions are never executed.
const parser = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  const { getDocument } = await import(workerData.module);
  const { pdfTables } = await import(workerData.tablesModule);
  const task = getDocument({ data: new Uint8Array(workerData.bytes), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, stopAtErrors: true, cMapUrl: workerData.cmaps, cMapPacked: true, standardFontDataUrl: workerData.fonts });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 2000) throw Error('PDF exceeds the 2000-page document limit.');
    if (workerData.start > pdf.numPages) throw Error('start_page exceeds the PDF page count.');
    const end = Math.min(pdf.numPages, workerData.end);
    const pages = [];
    let remaining = workerData.max;
    let truncated = false;
    let next = end < pdf.numPages ? end + 1 : 0;
    for (let number = workerData.start; number <= end; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const parts = [];
      let length = 0;
      let cut = false;
      let hasText = false;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        if (item.str.trim()) hasText = true;
        const text = item.str + (item.hasEOL ? '\\n' : ' ');
        if (length + text.length > remaining) {
          let limit = remaining - length;
          if (limit > 0 && /[\\uD800-\\uDBFF]/.test(text[limit - 1])) limit--;
          parts.push(text.slice(0, limit));
          cut = true;
          break;
        }
        parts.push(text);
        length += text.length;
      }
      const text = parts.join('').trim();
      let tables = [];
      const warnings = [...(!hasText ? ['NO_EXTRACTABLE_TEXT_POSSIBLE_OCR_REQUIRED'] : []), ...(cut ? ['PAGE_TEXT_TRUNCATED'] : [])];
      if (workerData.tables) {
        if (cut || content.items.length > 20000) warnings.push('TABLE_EXTRACTION_SKIPPED_RESOURCE_LIMIT');
        else {
          tables = pdfTables(content.items.filter(item => 'str' in item));
          if (JSON.stringify(tables).length > remaining - text.length) { tables = []; warnings.push('TABLE_EXTRACTION_SKIPPED_OUTPUT_LIMIT'); }
          if (!tables.length) warnings.push('NO_TABLE_DETECTED_NOT_PROOF_OF_ABSENCE');
        }
      }
      pages.push({ page: number, text, warnings, tables });
      remaining -= text.length;
      if (tables.length) remaining -= JSON.stringify(tables).length;
      page.cleanup();
      if (cut || remaining <= 0) { next = cut ? number : number < pdf.numPages ? number + 1 : 0; truncated = cut || next !== 0; break; }
    }
    parentPort.postMessage({ result: { page_count: pdf.numPages, pages, truncated: truncated || end < pdf.numPages, next_page: next } });
  } finally { await task.destroy(); }
})().catch(async error => (await import('node:worker_threads')).parentPort.postMessage({ error: error.name === 'PasswordException' ? 'Encrypted PDF is not supported. Provide an unencrypted copy.' : 'PDF parsing failed: ' + error.message }));
`

let activeParsers = 0

export async function extractPdf(bytes: Uint8Array, startPage: number, endPage: number, maxChars: number, signal: AbortSignal, tables = false): Promise<PdfResult> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(startPage) || startPage < 1 || !Number.isSafeInteger(endPage) || endPage < startPage || endPage - startPage >= 20) throw new RequestError('Read 1 to 20 pages per request using positive start_page/end_page.')
  if (!Number.isSafeInteger(maxChars) || maxChars < 100 || maxChars > 200000) throw new RequestError('max_chars must be between 100 and 200000.')
  if (activeParsers >= 2) throw new RequestError('PDF parser is busy; retry after the current requests finish.', 'resource_exhausted')
  const module = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs')
  const assets = dirname(dirname(dirname(fileURLToPath(module))))
  const tablesModule = new URL(import.meta.url.endsWith('.ts') ? './pdf-tables.ts' : './pdf-tables.js', import.meta.url).href
  const worker = new Worker(parser, { eval: true, workerData: { module, bytes, tables, tablesModule, start: startPage, end: endPage, max: maxChars, cmaps: join(assets, 'cmaps').replaceAll('\\', '/') + '/', fonts: join(assets, 'standard_fonts').replaceAll('\\', '/') + '/' }, resourceLimits: { maxOldGenerationSizeMb: 256 } })
  activeParsers += 1
  return new Promise<PdfResult>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error, result?: PdfResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      void worker.terminate().finally(() => { activeParsers -= 1 })
      if (error) reject(error)
      else if (result) resolve(result)
    }
    const abort = (): void => finish(new Error('PDF extraction cancelled.'))
    const timer = setTimeout(() => finish(new RequestError('PDF extraction exceeded the 30-second limit.', 'deadline_exceeded')), 30000)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    worker.once('error', error => finish(error))
    worker.once('exit', () => finish(new Error('PDF parser terminated without a result.')))
    worker.once('message', (message: { error?: string; result?: Omit<PdfResult, 'file_hash'> }) => {
      if (message.error) {
        const publicErrors = ['Encrypted PDF is not supported. Provide an unencrypted copy.', 'PDF parsing failed: PDF exceeds the 2000-page document limit.', 'PDF parsing failed: start_page exceeds the PDF page count.']
        finish(new RequestError(publicErrors.includes(message.error) ? message.error : 'PDF parsing failed. Verify that the PDF is readable.'))
      }
      else if (message.result) finish(undefined, { ...message.result, file_hash: `sha256:${createHash('sha256').update(bytes).digest('hex')}` })
      else finish(new Error('PDF parser returned no result.'))
    })
  })
}
