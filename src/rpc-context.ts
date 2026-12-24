import type * as grpc from '@grpc/grpc-js'
import type { PairRecord } from './authorization.js'
import type { ExecutionGrant } from './execution-grants.js'
import type { WorkspaceFiles } from './filesystem.js'
import type { ObjectValue } from './rpc-validators.js'

export interface RpcContext {
  readonly method: string
  readonly principal: PairRecord
  readonly grant: ExecutionGrant | undefined
  readonly files: WorkspaceFiles
  readonly signal: AbortSignal
  readonly rpc: grpc.ServerUnaryCall<ObjectValue, ObjectValue>
  readonly assertAuthorization: () => void
}
