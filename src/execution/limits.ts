import { RequestError } from '../request-error.js'

export const maximumCommandTimeoutMs = 30 * 60 * 1000
// Invalid UTF-8 can expand to three bytes per input byte when decoded. Keep
// even that response below the 16 MiB RPC limit, with room for its envelope.
export const maximumCommandOutputBytes = 4 * 1024 * 1024

export function commandLimits(request: Readonly<Record<string, unknown>>): { timeoutMs: number; outputLimitBytes: number } {
  return {
    timeoutMs: limit(request.timeout_ms, 120000, maximumCommandTimeoutMs, 'timeout_ms'),
    outputLimitBytes: limit(request.output_limit_bytes, 1048576, maximumCommandOutputBytes, 'output_limit_bytes')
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
