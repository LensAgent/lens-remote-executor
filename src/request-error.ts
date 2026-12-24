import { errnoCode } from './path-utils.js'

/** Expected request failures, distinguished from Executor storage or process faults. */
export class RequestError extends Error {
  constructor(message: string, readonly kind: 'invalid_argument' | 'not_found' | 'permission_denied' | 'conflict' | 'failed_precondition' | 'resource_exhausted' | 'deadline_exceeded' = 'invalid_argument') {
    super(message)
    this.name = 'RequestError'
  }
}

/** Apply only to filesystem operations on a caller-selected path, never internal storage. */
export function requestPathFailure(error: unknown): never {
  const code = errnoCode(error)
  if (code === 'ENOENT') throw new RequestError('The requested path does not exist.', 'not_found')
  if (code === 'ENOTDIR') throw new RequestError('The requested path contains a non-directory component.')
  if (code === 'EISDIR') throw new RequestError('The requested path is a directory.')
  if (code === 'ENAMETOOLONG' || code === 'EINVAL') throw new RequestError('The requested path is invalid.')
  if (code === 'ELOOP') throw new RequestError('The requested path contains too many symbolic links.')
  if (code === 'EACCES' || code === 'EPERM') throw new RequestError('The requested path is not accessible.', 'permission_denied')
  throw error
}
