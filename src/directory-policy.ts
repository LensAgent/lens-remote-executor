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

interface Grant { readonly client_id: string; readonly credential_sha256: string; readonly directories: readonly string[] }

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
        || !('directories' in entry) || !Array.isArray(entry.directories) || entry.directories.some((path: unknown) => typeof path !== 'string' || !isAbsolute(path))
        || ids.has(entry.client_id)) throw new DirectoryPolicyError('Invalid directory policy client.')
      ids.add(entry.client_id)
      const directories = await Promise.all((entry.directories as string[]).map(async path => {
        const canonical = await realpath(path)
        if (!containsDirectory(this.parent, canonical) || !(await stat(canonical)).isDirectory()) throw new DirectoryPolicyError('Invalid directory policy root.')
        return canonical
      }))
      grants.push({ client_id: entry.client_id, credential_sha256: entry.credential_sha256, directories })
    }
    return grants
  }

  async authorize(clientId: string | undefined, token: unknown): Promise<readonly string[]> {
    const grant = (await this.grants()).find(entry => entry.client_id === clientId)
    if (!grant || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)
      || !timingSafeEqual(Buffer.from(grant.credential_sha256, 'hex'), createHash('sha256').update(token).digest())) {
      throw new DirectoryPolicyError('Core service credential is not authorized.')
    }
    return grant.directories
  }
}
