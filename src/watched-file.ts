import { createHash } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { pathKey } from './path-utils.js'

export interface WatchedFileOptions<T> {
  readonly path: string
  readonly parse: (source: string) => T | Promise<T>
  readonly onUpdate: (value: T) => void
  readonly onError: (error: unknown) => void
  readonly pollIntervalMs?: number
}

/**
 * Serialized file watcher + polling fallback for administrator-owned JSON control files.
 * Deduplicates unchanged reloads via raw SHA-256 and logs background failure transitions once.
 */
export class WatchedFile<T> {
  #watcher: FSWatcher | undefined
  #poll: NodeJS.Timeout | undefined
  #tail: Promise<void> = Promise.resolve()
  #digest = ''
  #loaded = false
  #lastFailure = ''
  #closed = false

  constructor(private readonly options: WatchedFileOptions<T>) {}

  async start(): Promise<void> {
    const isClosed = (): boolean => this.#closed
    await this.reload()
    if (isClosed()) return
    try {
      const watchedDir = await realpath(dirname(this.options.path))
      if (isClosed()) return
      const watcher = watch(watchedDir, (_event, file) => {
        if (file === null || pathKey(file) === pathKey(basename(this.options.path))) this.#backgroundReload()
      })
      watcher.on('error', () => {
        // Polling remains active as the fallback if OS file watching fails.
      })
      watcher.unref()
      this.#watcher = watcher
    } catch {
      /* Polling remains the fallback when directory watching is unavailable. */
    }
    if (isClosed()) return
    this.#poll = setInterval(() => this.#backgroundReload(), this.options.pollIntervalMs ?? 1000)
    this.#poll.unref()
  }

  close(): void {
    this.#closed = true
    this.#watcher?.close()
    this.#watcher = undefined
    if (this.#poll !== undefined) clearInterval(this.#poll)
    this.#poll = undefined
  }

  reload(): Promise<void> {
    const isClosed = (): boolean => this.#closed
    const operation = this.#tail.then(async () => {
      if (isClosed()) return
      try {
        const source = await readFile(this.options.path, 'utf8')
        if (isClosed()) return
        const hash = createHash('sha256').update(source).digest('hex')
        if (hash === this.#digest && this.#loaded) return
        const parsed = await this.options.parse(source)
        if (isClosed()) return
        this.#digest = hash
        this.#loaded = true
        this.#lastFailure = ''
        this.options.onUpdate(parsed)
      } catch (error) {
        if (isClosed()) return
        this.#digest = ''
        this.#loaded = false
        this.options.onError(error)
        throw error
      }
    })
    this.#tail = operation.catch(() => undefined)
    return operation
  }

  #backgroundReload(): void {
    void this.reload().catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      if (detail !== this.#lastFailure) {
        this.#lastFailure = detail
        process.stderr.write(`Control file reload failed (${basename(this.options.path)}): ${detail}\n`)
      }
    })
  }
}
