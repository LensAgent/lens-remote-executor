export const STORAGE_IDLE_MS = 30 * 60 * 1000

interface Entry {
  activity: number
  generation: number
  processed: boolean
  readonly cool: (current: () => boolean) => Promise<boolean>
}

/** One process-owned queue bounds native compression concurrency across Evidence and audit. */
export class IdleMaintenance {
  readonly #entries = new Map<string, Entry>()
  readonly #now: () => number
  readonly #idleMs: number
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #closed = false

  constructor(options: { now?: () => number; idleMs?: number } = {}) {
    this.#now = options.now ?? Date.now
    this.#idleMs = options.idleMs ?? STORAGE_IDLE_MS
  }

  track(key: string, cool: Entry['cool']): void {
    if (this.#closed) return
    this.#entries.set(key, { activity: this.#now(), generation: 0, processed: false, cool })
  }

  touch(key: string, wroteHotData = false): void {
    const entry = this.#entries.get(key)
    if (entry === undefined) return
    entry.activity = this.#now()
    entry.generation += 1
    if (wroteHotData) entry.processed = false
  }

  start(onError: (error: unknown) => void, intervalMs = 60_000): void {
    if (this.#closed || this.#timer !== undefined) return
    this.#timer = setInterval(() => { void this.runDue().catch(onError) }, intervalMs)
    this.#timer.unref()
  }

  runDue(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    this.#running ??= this.#run().finally(() => { this.#running = undefined })
    return this.#running
  }

  async #run(): Promise<void> {
    const errors: unknown[] = []
    for (const [key, entry] of this.#entries) {
      if (this.#closed) break
      if (entry.processed || this.#now() - entry.activity < this.#idleMs) continue
      const generation = entry.generation
      const current = () => !this.#closed && this.#entries.get(key) === entry
        && entry.generation === generation && this.#now() - entry.activity >= this.#idleMs
      try { if (await entry.cool(current) && current()) entry.processed = true }
      catch (error) { errors.push(error) }
    }
    if (errors.length > 0) throw new AggregateError(errors, `Storage maintenance failed for ${errors.length} file(s).`)
  }

  async close(): Promise<void> {
    this.#closed = true
    if (this.#timer !== undefined) clearInterval(this.#timer)
    await this.#running
    this.#entries.clear()
  }
}
