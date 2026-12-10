import { createHash } from 'node:crypto'
import { readdir, open, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { CompressedLogError, readCompressedLogLines, type LogPosition } from './compressed-log.js'

export class AuditQueryError extends Error {
  constructor(readonly reason: 'invalid_cursor' | 'stale_cursor' | 'integrity' | 'limit' | 'unavailable') {
    super(`Audit query failed: ${reason}.`)
  }
}

interface ResumePoint {
  name: string
  position: LogPosition
  previous: string | null
  sequence: number
  segment: string | undefined
}

interface Continuation {
  scope: string
  cursor: string
  segments: Map<string, { stamp: string; incomplete: boolean }>
  resume: ResumePoint
}

const continuations = new Map<string, Continuation>()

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
    const available = new Set(entries)
    const names = entries.filter(name => name.endsWith('.zlog') && (!name.endsWith('.active.zlog') || !available.has(name.replace(/\.active\.zlog$/u, '.zlog'))))
      .map(name => ({ name, segmentName: name.replace(/\.active\.zlog$/u, '.zlog') }))
      .sort((left, right) => left.segmentName < right.segmentName ? -1 : left.segmentName > right.segmentName ? 1 : 0)
    const items: string[] = []
    let returnedBytes = 0
    let lastKey = ''
    let hasMore = false
    let cursorFound = after === ''
    const scope = JSON.stringify([directory, clientId, projectId, taskId])
    const continuation = continuations.get(scope)
    const prior = continuation?.scope === scope && continuation.cursor === after ? continuation : undefined
    const segments: Continuation['segments'] = new Map()
    let resume: ResumePoint | undefined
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
      try {
        const stamp = await fileStamp(file)
        const old = prior?.segments.get(name)
        const verified = old?.stamp === stamp
        if (verified && after.startsWith(segmentName + ':')) cursorFound = true
        if (verified && prior && (segmentName < prior.resume.name || hasMore)) {
          segments.set(name, old)
          incompleteTail ||= old.incomplete
          continue
        }
        const start = verified && prior?.resume.name === segmentName ? prior.resume : undefined
        let previous: string | null = start?.previous ?? null
        let sequence = start?.sequence ?? 0
        let segment = start?.segment
        let point: LogPosition = { block: 8, offset: 0 }
        let incomplete = false
        const lines = readCompressedLogLines(file, 32 * 1024 * 1024, start?.position, pos => { point = pos })
        for (;;) {
          const next = await lines.next()
          if (next.done) {
            if (next.value && !active) throw new AuditQueryError('integrity')
            incomplete = next.value
            break
          }
          const line = next.value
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
          const parent = previous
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
            resume ??= { name: segmentName, position: point, previous: parent, sequence: sequence - 1, segment }
            if (verified) { await lines.return(false); incomplete = old.incomplete; break }
          }
        }
        const endStamp = await fileStamp(file)
        if (verified && stamp !== endStamp) throw new AuditQueryError('unavailable')
        if (stamp === endStamp) segments.set(name, { stamp, incomplete })
        incompleteTail ||= incomplete
      } finally { await file.close() }
    }
    if (!cursorFound) throw new AuditQueryError('stale_cursor')
    continuations.delete(scope)
    if (resume) {
      continuations.set(scope, { scope, cursor: lastKey, resume, segments })
      if (continuations.size > 16) {
        const oldest = continuations.keys().next()
        if (!oldest.done) continuations.delete(oldest.value)
      }
    }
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

async function fileStamp(file: Awaited<ReturnType<typeof open>>): Promise<string> {
  const s = await file.stat({ bigint: true })
  return `${s.dev}/${s.ino}/${s.size}/${s.mtimeNs}/${s.ctimeNs}`
}

async function openAuditFile(path: string) {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.isSymbolicLink()) throw new AuditQueryError('integrity')
  return open(path, 'r')
}
