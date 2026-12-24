import { containsDirectory } from './path-utils.js'

export class BusinessPolicyError extends Error {
  readonly reasonCode = 'BUSINESS_MODE_RESTRICTION'
}

const readOnlyMethods = new Set(['Health', 'ReadFile', 'ViewImage', 'Glob', 'Grep', 'ListAllowedParent', 'ValidateWorkspacePaths'])

/** Server-owned opt-in policy. Pairing still does not identify an employee. */
export function enforceBusinessPolicy(method: string, request: Readonly<Record<string, unknown>>): void {
  if (!readOnlyMethods.has(method) || request.full_access === true || request.create_if_missing === true) {
    throw new BusinessPolicyError('The operation is disabled in read-only business mode.')
  }
}

export function pathsOverlap(first: string, second: string): boolean {
  return containsDirectory(first, second) || containsDirectory(second, first)
}
