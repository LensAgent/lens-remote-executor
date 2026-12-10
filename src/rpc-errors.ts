import * as grpc from '@grpc/grpc-js'
import { BusinessPolicyError } from './business-policy.js'
import { DirectoryPolicyError } from './directory-policy.js'
import { FileOperationError } from './file-edits.js'
import { ResourceBoundaryError } from './filesystem.js'
import { RequestError } from './request-error.js'

class ServiceError extends Error implements grpc.ServiceError {
  readonly details: string
  readonly metadata = new grpc.Metadata()

  constructor(message: string, readonly code: grpc.status) {
    super(message)
    this.details = message
  }
}

export function serviceError(message: string, code: grpc.status): grpc.ServiceError {
  return new ServiceError(message, code)
}

export function asServiceError(error: unknown, cancelled = false): grpc.ServiceError {
  if (error instanceof ServiceError) return error
  if (cancelled) return serviceError('EXECUTOR_CANCELLED: The operation was cancelled; effects may already have occurred.', grpc.status.CANCELLED)
  if (error instanceof ResourceBoundaryError || error instanceof BusinessPolicyError || error instanceof DirectoryPolicyError) {
    return serviceError(error.message, grpc.status.PERMISSION_DENIED)
  }
  if (error instanceof FileOperationError) return serviceError(JSON.stringify(error.details), grpc.status.INVALID_ARGUMENT)
  if (error instanceof RequestError) {
    const codes = { invalid_argument: grpc.status.INVALID_ARGUMENT, not_found: grpc.status.NOT_FOUND,
      permission_denied: grpc.status.PERMISSION_DENIED, conflict: grpc.status.ABORTED, failed_precondition: grpc.status.FAILED_PRECONDITION,
      resource_exhausted: grpc.status.RESOURCE_EXHAUSTED, deadline_exceeded: grpc.status.DEADLINE_EXCEEDED }
    return serviceError(error.message, codes[error.kind])
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return serviceError('EXECUTOR_STORAGE_FULL: Executor storage capacity is exhausted.', grpc.status.RESOURCE_EXHAUSTED)
  // Raw errno, subprocess stderr and arbitrary messages can contain internal paths,
  // commands or credentials. Only the explicitly classified failures above are public.
  return serviceError('EXECUTOR_INTERNAL: Executor could not complete the operation.', grpc.status.INTERNAL)
}
