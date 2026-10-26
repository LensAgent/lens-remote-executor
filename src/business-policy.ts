import { relative, isAbsolute } from 'node:path'

export class BusinessPolicyError extends Error {
  readonly reasonCode = 'BUSINESS_MODE_RESTRICTION'
}

const readOnlyMethods = new Set(['Health', 'ReadFile', 'ReadPdf', 'ViewImage', 'Glob', 'Grep', 'BrowseProject', 'ListAllowedParent', 'ValidateWorkspacePaths', 'QueryTaskAudit'])

/** Server-owned opt-in policy. Pairing still does not identify an employee. */
export function enforceBusinessPolicy(method: string, request: Readonly<Record<string, unknown>>): void {
  if (!readOnlyMethods.has(method) || request.full_access === true || request.create_if_missing === true) {
    throw new BusinessPolicyError('The operation is disabled in read-only business mode.')
  }
}

export function pathsOverlap(first: string, second: string): boolean {
  const contains = (parent: string, child: string): boolean => {
    const path = relative(parent, child)
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('../') && !path.startsWith('..\\'))
  }
  return contains(first, second) || contains(second, first)
}
