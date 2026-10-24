import { createHash } from 'node:crypto'
import { readdir, open, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { CompressedLogError, readCompressedLog } from './compressed-log.js'

export class AuditQueryError extends Error {
  constructor(readonly reason: 'invalid_cursor' | 'stale_cursor' | 'integrity' | 'limit' | 'unavailable') {
    super(`Audit query failed: ${reason}.`)
  }
}

/** Metadata-only, caller-scoped query. Pairing remains a declared device identity, not an employee. */
export async function queryAudit(directory: string, clientId: string, projectId: string, taskId: string, limit: number, cursor: string, touch?: (path: string) => void) {
  let after = ''
  if (cursor !== '') {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
      if (parsed.client_id !== clientId || parsed.project_id !== projectId || parsed.task_id !== taskId || typeof parsed.key !== 'string') throw new Error('Cursor scope mismatch')
      after = parsed.key
    } catch { throw new AuditQueryError('invalid_cursor') }
  }
  try {
    const entries = await readdir(directory)
    if (entries.some(name => name.endsWith('.jsonl'))) throw new AuditQueryError('integrity')
    const names = entries.filter(name => name.endsWith('.zlog'))
      .map(name => ({ name, segmentName: name.replace(/\.active\.zlog$/u, '.zlog') }))
      .sort((left, right) => left.segmentName < right.segmentName ? -1 : left.segmentName > right.segmentName ? 1 : 0)
    if (names.length > 1000) throw new AuditQueryError('limit')
    const items: string[] = []
    let scannedBytes = 0
    let returnedBytes = 0
    let lastKey = ''
    let hasMore = false
    let cursorFound = after === ''
    let incompleteTail = false
    for (const { name, segmentName } of names) {
      touch?.(join(directory, segmentName))
      let active = name.endsWith('.active.zlog')
      const file = await openAuditFile(join(directory, name)).catch((error: unknown) => {
        if (!active || typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error
        // Closing a segment can rename it after readdir/lstat. Retry only that exact sealed identity.
        active = false
        return openAuditFile(join(directory, segmentName))
      })
      let bytes: Buffer
      try {
        const decoded = await readCompressedLog(file, 32 * 1024 * 1024 - scannedBytes)
        bytes = decoded.bytes
        scannedBytes += bytes.length
        if (decoded.incompleteTail && !active) throw new AuditQueryError('integrity')
        incompleteTail ||= decoded.incompleteTail
      } finally { await file.close() }
      const lastNewline = bytes.lastIndexOf(10)
      if (lastNewline !== bytes.length - 1) {
        if (!active) throw new AuditQueryError('integrity')
        incompleteTail = true
      }
      const lines = lastNewline < 0 ? [] : bytes.subarray(0, lastNewline).toString('utf8').split('\n')
      let previous: string | null = null
      let sequence = 0
      let segment: string | undefined
      for (const line of lines) {
        let event: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(line)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid event')
          event = parsed as Record<string, unknown>
        } catch { throw new AuditQueryError('integrity') }
        const { hash, ...record } = event
        if (sequence === 0 && typeof record.segment_id === 'string') segment = record.segment_id
        if (segment === undefined || record.segment_id !== segment || record.sequence !== sequence + 1 || record.previous_hash !== previous || hash !== createHash('sha256').update(JSON.stringify(record)).digest('hex')) {
          throw new AuditQueryError('integrity')
        }
        previous = hash
        sequence += 1
        const key = `${segmentName}:${String(sequence).padStart(16, '0')}`
        const context = record.client_reported_context as Record<string, unknown> | null
        if (record.claimed_client_id !== clientId || context?.project_id !== projectId || context.task_id !== taskId) continue
        if (key === after) cursorFound = true
        if (key <= after) continue
        if (items.length < limit && returnedBytes + Buffer.byteLength(line) <= 1024 * 1024 && !hasMore) {
          items.push(line); returnedBytes += Buffer.byteLength(line); lastKey = key
        } else {
          if (items.length === 0) throw new AuditQueryError('limit')
          hasMore = true
        }
      }
    }
    if (!cursorFound) throw new AuditQueryError('stale_cursor')
    return { events_json: items,
      next_cursor: hasMore ? Buffer.from(JSON.stringify({ client_id: clientId, project_id: projectId, task_id: taskId, key: lastKey })).toString('base64url') : '',
      incomplete_tail: incompleteTail, integrity: 'local_hash_chains_checked_not_externally_anchored',
      ordering: 'segment_filename_then_sequence', scope: 'requesting_declared_client_project_task', completeness: 'partial' }
  } catch (error) {
    if (error instanceof AuditQueryError) throw error
    if (error instanceof CompressedLogError) throw new AuditQueryError(error.reason)
    throw new AuditQueryError('unavailable')
  }
}

async function openAuditFile(path: string) {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.isSymbolicLink()) throw new AuditQueryError('integrity')
  return open(path, 'r')
}
