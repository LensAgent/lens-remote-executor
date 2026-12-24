import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { containsDirectory } from './path-utils.js'
import { WatchedFile } from './watched-file.js'

export { containsDirectory }

export class DirectoryPolicyError extends Error {
  readonly reasonCode = 'CLIENT_DIRECTORY_DENIED'
}

export type DirectoryPermission = 'list' | 'read' | 'search' | 'write'
export interface DirectoryGrant { readonly path: string; readonly permissions: readonly DirectoryPermission[] }
interface Grant { readonly client_id: string; readonly directories: readonly DirectoryGrant[] }

export function requireDirectoryPermissions(grants: readonly DirectoryGrant[], path: string, permissions: readonly DirectoryPermission[]): void {
  if (!permissions.every(permission => grants.some(grant => containsDirectory(grant.path, path) && grant.permissions.includes(permission)))) {
    throw new DirectoryPolicyError('The Core client lacks the required directory permissions.')
  }
}

export function directoryOperationPermissions(method: string, request: Readonly<Record<string, unknown>>): readonly DirectoryPermission[] {
  if (request.full_access === true || request.create_if_missing === true) throw new DirectoryPolicyError('Unrestricted access and directory creation are disabled.')
  switch (method) {
    case 'Health': case 'ValidateWorkspacePaths': return []
    case 'ReadFile': case 'ViewImage': return ['read']
    case 'ListAllowedParent': return ['list']
    case 'Glob': return ['search', 'list']
    case 'Grep': return ['search', 'read']
    case 'EditFile': return request.operation === undefined || request.operation === 'create' ? ['write'] : ['read', 'write']
    case 'PatchFile': return ['read', 'write']
    default: throw new DirectoryPolicyError('The operation is disabled under directory permissions.')
  }
}

/** Administrator-owned authorization for an already authenticated Core. Requests use the current snapshot. */
export class DirectoryPolicy {
  #snapshot: readonly Grant[] | undefined
  readonly #watched: WatchedFile<readonly Grant[]>
  onChanged: () => void = () => undefined

  private constructor(readonly path: string, readonly parent: string) {
    this.#watched = new WatchedFile({
      path,
      parse: source => this.parse(source),
      onUpdate: next => {
        this.#snapshot = next
        this.onChanged()
      },
      onError: () => {
        this.#snapshot = undefined
        this.onChanged()
      }
    })
  }

  static async load(path: string, parent: string): Promise<DirectoryPolicy> {
    const policy = new DirectoryPolicy(resolve(path), await realpath(parent))
    await policy.#watched.start()
    return policy
  }

  close(): void { this.#watched.close() }
  reload(): Promise<void> { return this.#watched.reload() }

  private async parse(source: string): Promise<readonly Grant[]> {
    const document: unknown = JSON.parse(source)
    if (typeof document !== 'object' || document === null || Array.isArray(document)) throw new DirectoryPolicyError('Invalid directory policy.')
    const rawClients = (document as Record<string, unknown>).clients
    if (!Array.isArray(rawClients)) throw new DirectoryPolicyError('Invalid directory policy.')
    const ids = new Set<string>()
    const grants: Grant[] = []
    for (const rawEntry of rawClients as unknown[]) {
      if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) throw new DirectoryPolicyError('Invalid directory policy client.')
      const entry = rawEntry as Record<string, unknown>
      if (typeof entry.client_id !== 'string' || !Array.isArray(entry.directories) || ids.has(entry.client_id)) {
        throw new DirectoryPolicyError('Invalid directory policy client.')
      }
      ids.add(entry.client_id)
      const directories = await Promise.all((entry.directories as unknown[]).map(async rawDir => {
        if (typeof rawDir !== 'object' || rawDir === null || Array.isArray(rawDir)) throw new DirectoryPolicyError('Invalid directory permissions.')
        const directory = rawDir as Record<string, unknown>
        if (typeof directory.path !== 'string' || !isAbsolute(directory.path)
          || !Array.isArray(directory.permissions)
          || directory.permissions.some((permission: unknown) => typeof permission !== 'string' || !['list', 'read', 'search', 'write'].includes(permission))) {
          throw new DirectoryPolicyError('Invalid directory permissions.')
        }
        const canonical = await realpath(directory.path)
        if (!containsDirectory(this.parent, canonical) || !(await stat(canonical)).isDirectory()) throw new DirectoryPolicyError('Invalid directory policy root.')
        return { path: canonical, permissions: directory.permissions as DirectoryPermission[] }
      }))
      grants.push({ client_id: entry.client_id, directories })
    }
    return grants
  }

  authorize(clientId: string): readonly DirectoryGrant[] {
    const grant = this.#snapshot?.find(entry => entry.client_id === clientId)
    if (!grant) throw new DirectoryPolicyError('Core client has no active directory authorization.')
    return grant.directories
  }
}
