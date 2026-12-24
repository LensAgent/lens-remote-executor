import { fileError, type FileEdit } from './file-edits.js'
import { RequestError } from './request-error.js'

export type ObjectValue = Readonly<Record<string, unknown>>

export function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new RequestError('A required string is missing.')
  return value
}

export function text(value: unknown): string {
  if (typeof value !== 'string') throw new RequestError('A required text value is missing.')
  return value
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function strings(value: unknown, maxItems?: number): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new RequestError('A string array is invalid.')
  if (maxItems !== undefined && value.length > maxItems) throw new RequestError(`Array exceeds the maximum of ${maxItems} items.`)
  return value as readonly string[]
}

export function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== 'string')) {
    throw new RequestError('An environment map is invalid.')
  }
  return value as Readonly<Record<string, string>>
}

export function range(value: unknown, fallback: number, minimum: number, maximum: number): number {
  // Protobuf scalar fields omitted by a caller arrive as zero.
  if (value === undefined || value === 0) return fallback
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new RequestError(`Expected an integer between ${minimum} and ${maximum}.`)
  }
  return value as number
}

export function fileEdits(value: unknown, path: string): readonly FileEdit[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fileError('EDIT_INVALID', path, 'edits must be an array.')
  return value.map((entry: unknown, edit_index) => {
    if (typeof entry !== 'object' || entry === null) {
      fileError('EDIT_INVALID', path, 'Each edit requires old_string and new_string text.', { edit_index })
    }
    const fields = entry as Record<string, unknown>
    if (typeof fields.old_string !== 'string' || typeof fields.new_string !== 'string'
      || (fields.replace_all !== undefined && typeof fields.replace_all !== 'boolean')) {
      fileError('EDIT_INVALID', path, 'Each edit requires old_string and new_string text.', { edit_index })
    }
    return { old_string: fields.old_string, new_string: fields.new_string, replace_all: fields.replace_all === true }
  })
}

export function envBoolean(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[name]
  if (value === undefined) return false
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`${name} must be true or false.`)
}

export function isLoopbackHost(value: string): boolean {
  const hostValue = value.toLowerCase().replace(/^\[|\]$/gu, '')
  return hostValue === 'localhost' || hostValue === '127.0.0.1' || hostValue === '::1'
}
