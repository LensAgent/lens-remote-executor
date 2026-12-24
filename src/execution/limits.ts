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
  let units = 0, run = 0, previous = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    let step = 1
    let kind = 0
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const low = value.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) { step = 2; i++ }
    } else if (code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0xfeff
      || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000) {
      kind = 1 // space
    } else if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
      kind = 2 // word
    }
    if (kind !== 0 && kind === previous) {
      if (run++ % 4 === 0) units++
    } else {
      run = 1
      previous = kind
      units += step
    }
    if (units > 1500) throw new RequestError('Input exceeds 1500 estimated tokens.')
  }
}

function limit(value: unknown, fallback: number, maximum: number, name: string): number {
  // Omitted protobuf scalars decode as zero.
  if (value === undefined || value === 0) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new RequestError(`${name} must be an integer between 1 and ${maximum}.`)
  }
  return value as number
}
