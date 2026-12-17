import { RequestError } from '../request-error.js'

export const maximumCommandTimeoutMs = 24 * 60 * 60 * 1000
export const maximumCommandOutputBytes = 1024 ** 3
export const commandPageBytes = 256 * 1024

export function commandLimits(request: Readonly<Record<string, unknown>>): { timeoutMs: number; outputLimitBytes: number } {
  return {
    timeoutMs: limit(request.timeout_ms, 4 * 60 * 60 * 1000, maximumCommandTimeoutMs, 'timeout_ms'),
    outputLimitBytes: limit(request.output_limit_bytes, 16 * 1024 ** 2, maximumCommandOutputBytes, 'output_limit_bytes')
  }
}

// Match Lens Core estimateTokens(...).expected without depending on another checkout.
export function checkTerminalInput(value: string): void {
  let units = 0, run = 0, previous = ''
  for (const ch of value) {
    const kind = /\s/u.test(ch) ? 'space' : /[a-zA-Z0-9_]/u.test(ch) ? 'word' : ''
    if (kind && kind === previous) {
      if (run++ % 4 === 0) units++
    } else {
      run = 1
      previous = kind
      units += ch.length
    }
    if (units > 1500) throw new RequestError('Input exceeds 1500 estimated tokens.')
  }
}

function limit(value: unknown, fallback: number, maximum: number, name: string): number {
  // Omitted protobuf scalars decode as zero.
  if (value === undefined || value === 0) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RequestError(`${name} must be an integer between 1 and ${maximum}.`)
  }
  return value
}
