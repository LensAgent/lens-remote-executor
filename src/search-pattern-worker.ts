import { parentPort } from 'node:worker_threads'
import type { MatchRequest } from './search-worker.js'

if (parentPort) {
  const port = parentPort
  port.on('message', ({ pattern, text, lines, limit }: MatchRequest) => {
    const matches: number[] = []
    const candidates = lines ? text.split(/\r?\n/u) : [text]
    for (const [index, candidate] of candidates.entries()) {
      if (pattern.test(candidate)) matches.push(index)
      if (matches.length >= limit) break
    }
    port.postMessage(matches)
  })
}
