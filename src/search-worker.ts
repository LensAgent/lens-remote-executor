import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { RequestError } from './request-error.js'

export interface MatchRequest {
  readonly pattern: RegExp
  readonly text: string
  readonly lines: boolean
  readonly limit: number
}
export type Match = (pattern: RegExp, text: string, lines?: boolean, limit?: number) => Promise<number[]>

let active = 0
export async function runSearch<T>(signal: AbortSignal, search: (match: Match) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (active >= 8) throw new RequestError('Search workers are busy.', 'failed_precondition')
  const worker = new Worker(new URL(import.meta.url.endsWith('.ts') ? './search-pattern-worker.ts' : './search-pattern-worker.js', import.meta.url), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } })
  active++
  const lifetime = new AbortController()
  worker.on('error', (error) => lifetime.abort(error))
  worker.on('exit', () => lifetime.abort(new Error('Search worker exited.')))
  try {
    return await search(async (pattern, text, lines = false, limit = 1) => {
      const timeout = AbortSignal.timeout(2000)
      const stop = AbortSignal.any([signal, lifetime.signal, timeout])
      stop.throwIfAborted()
      const response = once(worker, 'message', { signal: stop })
      worker.postMessage({ pattern, text, lines, limit } satisfies MatchRequest)
      try {
        const [indices] = await response as [number[]]
        return indices
      } catch (error) {
        if (timeout.aborted) throw new RequestError('Search pattern exceeded its matching time limit.')
        throw error
      }
    })
  } finally {
    try { await worker.terminate() } finally { active-- }
  }
}
