import { mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { ResourceBoundaryError, writeAtomic } from './filesystem.js'
import { isMissing, isProtectedPath, type ProtectedResource } from './path-utils.js'

export class LocalFolderGrants {
  readonly #path: string
  #grants: Record<string, string[]> = {}
  #queue = Promise.resolve()

  private constructor(path: string, grants: Record<string, string[]>) {
    this.#path = path
    this.#grants = grants
  }

  static async load(stateDir: string, enabled: boolean): Promise<LocalFolderGrants> {
    const path = resolve(stateDir, 'local-folder-grants.json')
    if (!enabled) return new LocalFolderGrants(path, {})
    try {
      const value: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.entries(value).some(([id, roots]) => !id.startsWith('sha256:') || !Array.isArray(roots) || roots.some(root => typeof root !== 'string'))) {
        throw new Error('Invalid local folder grants.')
      }
      return new LocalFolderGrants(path, value as Record<string, string[]>)
    } catch (error) {
      if (!isMissing(error)) throw error
      return new LocalFolderGrants(path, {})
    }
  }

  rootsFor(clientId: string): readonly string[] {
    return this.#grants[clientId] ?? []
  }

  async grant(
    clientId: string,
    chosen: string,
    protectedResources: readonly ProtectedResource[],
    signal: AbortSignal,
    authorize: () => void,
    onGranted: () => void
  ): Promise<string> {
    const root = await realpath(chosen)
    if (isProtectedPath(protectedResources, root)) {
      throw new ResourceBoundaryError('Executor control resources are not accessible through Workspace operations.')
    }
    const save = this.#queue.then(async () => {
      signal.throwIfAborted()
      authorize()
      const next = { ...this.#grants, [clientId]: [...new Set([...(this.#grants[clientId] ?? []), root])] }
      await mkdir(dirname(this.#path), { recursive: true })
      onGranted()
      await writeAtomic(this.#path, Buffer.from(JSON.stringify(next, null, 2)), false, () => {
        signal.throwIfAborted()
        authorize()
      }, 0o600)
      this.#grants = next
    })
    this.#queue = save.catch(() => undefined)
    await save
    return root
  }
}
