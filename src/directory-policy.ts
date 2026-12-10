import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export class DirectoryPolicyError extends Error {
  readonly reasonCode = 'CLIENT_DIRECTORY_DENIED'
}

export function containsDirectory(root: string, path: string): boolean {
  const value = relative(root, path)
  return value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`))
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
    case 'Health': case 'QueryTaskAudit': case 'ValidateWorkspacePaths': return []
    case 'ReadFile': case 'ReadPdf': case 'ViewImage': return ['read']
    case 'BrowseProject': case 'ListAllowedParent': return ['list']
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
  #digest = ''
  #watcher: FSWatcher | undefined
  #poll: NodeJS.Timeout | undefined
  #tail = Promise.resolve()
  onChanged: () => void = () => undefined
  private constructor(readonly path: string, readonly parent: string) {}

  static async load(path: string, parent: string): Promise<DirectoryPolicy> {
    const policy = new DirectoryPolicy(resolve(path), await realpath(parent))
    await policy.reload()
    try {
      policy.#watcher = watch(await realpath(dirname(policy.path)), (_event, file) => {
        if (file === null || file === basename(policy.path)) void policy.reload().catch(() => undefined)
      })
      policy.#watcher.unref()
    } catch { /* Periodic reconciliation still enforces changes and read failures. */ }
    policy.#poll = setInterval(() => { void policy.reload().catch(() => undefined) }, 1000)
    policy.#poll.unref()
    return policy
  }

  close(): void { this.#watcher?.close(); clearInterval(this.#poll) }
  reload(): Promise<void> {
    const operation = this.#tail.then(async () => {
      try {
        const source = await readFile(this.path, 'utf8'), hash = createHash('sha256').update(source).digest('hex')
        if (hash === this.#digest && this.#snapshot !== undefined) return
        const next = await this.parse(source)
        this.#snapshot = next; this.#digest = hash; this.onChanged()
      } catch (error) { this.#snapshot = undefined; this.#digest = ''; this.onChanged(); throw error }
    })
    this.#tail = operation.catch(() => undefined)
    return operation
  }

  private async parse(source: string): Promise<readonly Grant[]> {
    const document: unknown = JSON.parse(source)
    if (typeof document !== 'object' || document === null || !('clients' in document) || !Array.isArray(document.clients)) throw new DirectoryPolicyError('Invalid directory policy.')
    const ids = new Set<string>()
    const grants: Grant[] = []
    for (const entry of document.clients as unknown[]) {
      if (typeof entry !== 'object' || entry === null || !('client_id' in entry) || typeof entry.client_id !== 'string'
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
