import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractPdf } from './pdf.ts'
import { resolveProtectedResources, WorkspaceFiles } from './filesystem.ts'

function samplePdf(): Uint8Array {
  const rows = [['Name', 'Count'], ['Apples', '2'], ['Pears', '3']]
  const stream = rows.flatMap((row, index) => row.map((text, column) =>
    `BT /F1 12 Tf 1 0 0 1 ${50 + column * 180} ${720 - index * 20} Tm (${text}) Tj ET`
  )).join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ]
  let document = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(document))
    document += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = Buffer.byteLength(document)
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  document += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(document)
}

test('PDF extraction rejects invalid ranges and cancels an active parser', async () => {
  const bytes = samplePdf()
  const signal = new AbortController().signal
  await assert.rejects(extractPdf(bytes, 0, 1, 1000, signal), /positive start_page/u)
  await assert.rejects(extractPdf(bytes, 1, 21, 1000, signal), /1 to 20 pages/u)
  const controller = new AbortController()
  const pending = extractPdf(bytes, 1, 1, 1000, controller.signal)
  controller.abort()
  await assert.rejects(pending, /cancelled/u)
})

test('PDF workers extract page text and opt-in aligned tables from real PDF bytes', async () => {
  const bytes = samplePdf()
  const signal = new AbortController().signal
  const text = await extractPdf(bytes, 1, 1, 1000, signal)
  assert.equal(text.page_count, 1)
  assert.equal(text.truncated, false)
  assert.equal(text.next_page, 0)
  assert.match(text.file_hash, /^sha256:[a-f0-9]{64}$/u)
  assert.match(text.pages[0]?.text ?? '', /Name\s+Count\s+Apples\s+2\s+Pears\s+3/u)
  assert.deepEqual(text.pages[0]?.tables, [])
  const aligned = await extractPdf(bytes, 1, 1, 1000, signal, true)
  assert.equal(aligned.file_hash, text.file_hash)
  assert.deepEqual(aligned.pages[0]?.tables[0]?.rows.map(row => row.cells), [['Name', 'Count'], ['Apples', '2'], ['Pears', '3']])
  assert.ok(aligned.pages[0].tables[0].warnings.includes('HEURISTIC_COLUMN_ALIGNMENT_VERIFY_AGAINST_PDF'))
})

test('PDF file reads enforce Workspace, control-file, alias and current authorization boundaries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-pdf-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace'), controls = join(workspace, 'controls')
  await mkdir(controls, { recursive: true })
  const ordinary = join(workspace, 'ordinary.pdf'), protectedFile = join(workspace, 'pair.json')
  const protectedNested = join(controls, 'document.pdf'), outside = join(root, 'outside.pdf')
  const bytes = samplePdf()
  await Promise.all([ordinary, protectedFile, protectedNested, outside].map(path => writeFile(path, bytes)))
  const protections = await resolveProtectedResources([{ path: protectedFile, kind: 'file' }, { path: controls, kind: 'directory' }])
  let authorized = true
  const files = new WorkspaceFiles(workspace, undefined, [], [], () => {
    if (!authorized) throw new Error('authorization revoked')
  }, protections)
  const signal = new AbortController().signal
  assert.deepEqual(await files.pdfBytes([workspace], ordinary, false, signal), bytes)
  await assert.rejects(files.pdfBytes([workspace], outside, false, signal), /escapes the Workspace/u)
  const alias = join(workspace, 'alias')
  await symlink(controls, alias, process.platform === 'win32' ? 'junction' : 'dir')
  for (const fullAccess of [false, true]) {
    await assert.rejects(files.pdfBytes([workspace], protectedFile, fullAccess, signal), /control resources/u)
    await assert.rejects(files.pdfBytes([workspace], join(alias, 'document.pdf'), fullAccess, signal), /control resources/u)
  }
  authorized = false
  await assert.rejects(files.pdfBytes([workspace], ordinary, false, signal), /authorization revoked/u)
})
