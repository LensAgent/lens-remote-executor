import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { RequestError } from './request-error.js'

export interface SearchOptions {
  readonly pattern: RegExp
  readonly mode: string
  readonly before: number
  readonly after: number
  readonly invert: boolean
  readonly column: boolean
  readonly limit: number
  readonly byteLimit: number
  readonly path: string
}

export type MatchRequest =
  | { kind: 'init'; include: readonly RegExp[]; exclude: readonly RegExp[] }
  | { kind: 'paths'; paths: readonly string[] }
  | { kind: 'content'; options: SearchOptions; first: boolean; last: boolean; text: string }
  | { kind: 'reset' }

export interface SearchResult {
  hits: number
  matchedIndices?: readonly number[]
  rows: { path: string; line?: number; column?: number; text?: string; context?: boolean; count?: number }[]
  bytes: number
  reason?: 'max_results' | 'output_bytes'
}

export type Match = (request: MatchRequest) => Promise<SearchResult>

let active = 0

export async function runSearch<T>(signal: AbortSignal, search: (match: Match) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (active >= 8) throw new RequestError('Search workers are busy.', 'failed_precondition')
  const worker = new Worker(
    new URL(import.meta.url.endsWith('.ts') ? './search-pattern-worker.ts' : './search-pattern-worker.js', import.meta.url),
    { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } }
  )
  active++
  const lifetime = new AbortController()
  worker.on('error', (error) => lifetime.abort(error))
  worker.on('exit', () => lifetime.abort(new Error('Search worker exited.')))
  try {
    return await search(async request => {
      const timeout = AbortSignal.timeout(2000)
      const stop = AbortSignal.any([signal, lifetime.signal, timeout])
      stop.throwIfAborted()
      const response = once(worker, 'message', { signal: stop })
      worker.postMessage(request)
      try {
        const [result] = await response as [SearchResult]
        return result
      } catch (error) {
        if (timeout.aborted) throw new RequestError('Search pattern exceeded its matching time limit.')
        throw error
      }
    })
  } finally {
    try { await worker.terminate() } finally { active-- }
  }
}
