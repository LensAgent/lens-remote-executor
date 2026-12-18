import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandPageBytes } from './limits.js'
import { RequestError } from '../request-error.js'

// An unlinked spool survives RPC disconnects and disappears when its last handle closes.
function spool(): number {
  const path = join(tmpdir(), 'lens-output-' + randomUUID())
  const fd = openSync(path, 'wx+', 0o600)
  try {
    unlinkSync(path)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function write(fd: number, offset: number, data: Buffer): void {
  for (let pos = 0; pos < data.length;) {
    const n = writeSync(fd, data, pos, data.length - pos, offset + pos)
    if (!n) throw new Error('Cannot spool terminal output.')
    pos += n
  }
}

function read(fd: number, offset: number, size: number): Buffer {
  const data = Buffer.allocUnsafe(size)
  for (let pos = 0; pos < size;) {
    const n = readSync(fd, data, pos, size - pos, offset + pos)
    if (!n) throw new Error('Incomplete terminal spool.')
    pos += n
  }
  return data
}

const sources = ['stdout', 'stderr', 'pty', 'resize'] as const
type Source = typeof sources[number]
const recordBytes = 16

// Event metadata is disk-backed too. A terminal emitting many tiny writes must
// not allocate a JS object per event for the lifetime of a long-running job.
export class TerminalLog {
  readonly #data = spool()
  readonly #index: number
  readonly #read: { start: number; end: number }[] = []
  #acknowledged = 0
  count = 0
  size = 0

  constructor(columns: number, rows: number, readonly windowBytes: number) {
    try { this.#index = spool() }
    catch (error) { closeSync(this.#data); throw error }
    try { this.resize(columns, rows) }
    catch (error) { this.close(); throw error }
  }

  close(): void {
    closeSync(this.#data)
    closeSync(this.#index)
  }

  // Only materialize the live tail on demand. Advancing its lower bound must
  // never acknowledge a byte: the evicted prefix remains addressable on disk.
  get unreadOffset(): number {
    const start = Math.max(0, this.size - this.windowBytes)
    for (const range of this.#read) {
      if (range.start > start) break
      if (range.end > start) return range.end
    }
    return start
  }

  get overLimit(): boolean {
    const consumed = this.#read[0]?.start === 0 ? this.#read[0].end : 0
    return this.size - consumed > this.windowBytes
  }

  get readRanges() { return this.#read.slice() }
  get unreadBytes(): number { return this.size - this.#acknowledged }

  acknowledge(start: number, end: number): void {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > this.size) {
      throw new RequestError('Invalid terminal byte range.')
    }
    if (start === end) return
    let first = 0
    while ((this.#read[first]?.end ?? Infinity) < start) first++
    let next = first
    for (let range = this.#read[next]; range && range.start <= end; range = this.#read[++next]) {
      this.#acknowledged -= range.end - range.start
      start = Math.min(start, range.start)
      end = Math.max(end, range.end)
    }
    this.#read.splice(first, next - first, { start, end })
    this.#acknowledged += end - start
  }

  #record(source: Source, length: number, columns = 0, rows = 0): void {
    const record = Buffer.alloc(recordBytes)
    record.writeDoubleLE(this.size)
    record.writeUInt32LE(length, 8)
    record.writeUInt32LE((sources.indexOf(source) << 24) | (columns << 12) | rows, 12)
    write(this.#index, this.count * recordBytes, record)
    this.count++
    this.size += length
  }

  resize(columns: number, rows: number): void {
    this.#record('resize', 0, columns, rows)
  }

  append(source: Exclude<Source, 'resize'>, data: Buffer): void {
    write(this.#data, this.size, data)
    for (let i = 0; i < data.length; i += commandPageBytes) {
      this.#record(source, Math.min(commandPageBytes, data.length - i))
    }
  }

  #locate(offset: number): number {
    let lo = 0, hi = this.count
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      const record = read(this.#index, mid * recordBytes, recordBytes)
      const start = record.readDoubleLE()
      if (start < offset && start + record.readUInt32LE(8) <= offset) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  page(offset: number, index: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.size ||
      !Number.isSafeInteger(index) || index < 0 || index > this.count) throw new RequestError('Invalid terminal cursor.')
    if (!index && offset) index = this.#locate(offset)
    const records = read(this.#index, index * recordBytes, Math.min(1024, this.count - index) * recordBytes)
    const events = []
    let next = offset
    if (index === this.count && next !== this.size) throw new RequestError('Terminal cursor mismatch.')
    for (let pos = 0; pos < records.length; pos += recordBytes) {
      const start = records.readDoubleLE(pos)
      const end = start + records.readUInt32LE(pos + 8)
      if (start > next || next > end) throw new RequestError('Terminal cursor mismatch.')
      if (end - offset > commandPageBytes) break
      const flags = records.readUInt32LE(pos + 12)
      events.push({ index: index++, source: sources[flags >>> 24], offset: next,
        data: read(this.#data, next, end - next), columns: (flags >>> 12) & 4095, rows: flags & 4095 })
      next = end
    }
    return { events, offset, next_offset: next, next_event_index: index, has_more: index < this.count }
  }
}
