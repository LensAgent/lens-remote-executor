import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export class DirectoryPolicyError extends Error {
  readonly reasonCode = 'CLIENT_DIRECTORY_DENIED'
}

export function containsDirectory(root: string, path: string): boolean {
  const value = relative(root, path)
  return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`))
}

export type DirectoryPermission = 'list' | 'read' | 'search' | 'write'
export interface DirectoryGrant { readonly path: string; readonly permissions: readonly DirectoryPermission[] }
interface Grant { readonly client_id: string; readonly credential_sha256: string; readonly directories: readonly DirectoryGrant[] }

export function requireDirectoryPermissions(grants: readonly DirectoryGrant[], path: string, permissions: readonly DirectoryPermission[]): void {
  if (!permissions.every(permission => grants.some(grant => containsDirectory(grant.path, path) && grant.permissions.includes(permission)))) {
    throw new DirectoryPolicyError('The Core client lacks the required directory permissions.')
  }
}

export function directoryOperationPermissions(method: string, request: Readonly<Record<string, unknown>>): readonly DirectoryPermission[] {
  if (request.full_access === true || request.create_if_missing === true) throw new DirectoryPolicyError('Unrestricted access and directory creation are disabled.')
  switch (method) {
    case 'Health': case 'QueryTaskAudit': case 'ValidateWorkspacePaths': return []
    case 'ReadFile': case 'ReadPdf': case 'ViewImage': return ['read']
    case 'BrowseProject': case 'ListAllowedParent': return ['list']
    case 'Glob': return ['search', 'list']
    case 'Grep': return ['search', 'read']
    case 'EditFile': case 'PatchFile': return ['write']
    default: throw new DirectoryPolicyError('The operation is disabled under directory permissions.')
  }
}

/** Administrator-owned, reloaded for every RPC; invalid or missing policy fails closed. */
export class DirectoryPolicy {
  private constructor(readonly path: string, readonly parent: string) {}

  static async load(path: string, parent: string): Promise<DirectoryPolicy> {
    const policy = new DirectoryPolicy(resolve(path), await realpath(parent))
    await policy.grants()
    return policy
  }

  private async grants(): Promise<readonly Grant[]> {
    const document: unknown = JSON.parse(await readFile(this.path, 'utf8'))
    if (typeof document !== 'object' || document === null || !('clients' in document) || !Array.isArray(document.clients)) throw new DirectoryPolicyError('Invalid directory policy.')
    const ids = new Set<string>()
    const grants: Grant[] = []
    for (const entry of document.clients as unknown[]) {
      if (typeof entry !== 'object' || entry === null || !('client_id' in entry) || typeof entry.client_id !== 'string'
        || !('credential_sha256' in entry) || typeof entry.credential_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.credential_sha256)
        || !('directories' in entry) || !Array.isArray(entry.directories)
        || ids.has(entry.client_id)) throw new DirectoryPolicyError('Invalid directory policy client.')
      ids.add(entry.client_id)
      const directories = await Promise.all((entry.directories as unknown[]).map(async value => {
        // Legacy string grants retain their previous read-only behavior; write always requires an explicit grant.
        const directory = typeof value === 'string' ? { path: value, permissions: ['list', 'read', 'search'] } : value
        if (typeof directory !== 'object' || directory === null || !('path' in directory) || typeof directory.path !== 'string' || !isAbsolute(directory.path)
          || !('permissions' in directory) || !Array.isArray(directory.permissions)
          || directory.permissions.some((permission: unknown) => typeof permission !== 'string' || !['list', 'read', 'search', 'write'].includes(permission))) throw new DirectoryPolicyError('Invalid directory permissions.')
        const path = directory.path
        const canonical = await realpath(path)
        if (!containsDirectory(this.parent, canonical) || !(await stat(canonical)).isDirectory()) throw new DirectoryPolicyError('Invalid directory policy root.')
        return { path: canonical, permissions: directory.permissions as DirectoryPermission[] }
      }))
      grants.push({ client_id: entry.client_id, credential_sha256: entry.credential_sha256, directories })
    }
    return grants
  }

  async authorize(clientId: string | undefined, token: unknown): Promise<readonly DirectoryGrant[]> {
    const grant = (await this.grants()).find(entry => entry.client_id === clientId)
    if (!grant || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)
      || !timingSafeEqual(Buffer.from(grant.credential_sha256, 'hex'), createHash('sha256').update(token).digest())) {
      throw new DirectoryPolicyError('Core service credential is not authorized.')
    }
    return grant.directories
  }
}
