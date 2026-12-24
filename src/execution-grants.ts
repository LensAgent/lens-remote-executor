import { randomUUID } from 'node:crypto'
import * as grpc from '@grpc/grpc-js'
import { isAbsolute } from 'node:path'
import type { ExecutorAccess, PairRecord } from './authorization.js'
import { resolveProtectedResources, type ProtectedResource } from './filesystem.js'
import { validateCallerPath } from './path-utils.js'
import { serviceError } from './rpc-errors.js'

type Value = Readonly<Record<string, unknown>>
export const RPC_PERMISSIONS: Readonly<Record<string, string>> = {
  ReadFile: 'file.read', ViewImage: 'file.read', Glob: 'file.read', Grep: 'file.read',
  EditFile: 'file.write', PatchFile: 'file.write', DescribeCallHistory: 'file.read',
  RunCommand: 'process.execute', ListTerminals: 'process.execute', ListShells: 'process.execute', DeleteCallHistory: 'runtime.manage',
  ListAllowedParent: 'project.write', ValidateWorkspacePaths: 'project.write', OpenInFileManager: 'project.read', ChooseWorkspaceFolder: 'project.write'
}
export interface ExecutionGrant {
  readonly id: string
  readonly owner: string
  readonly ownerEpoch: number
  readonly coreBootId: string
  readonly scopeId: string
  readonly scopeEpoch: number
  readonly runId: string
  readonly projectId: string
  readonly taskId: string
  readonly agentId: string
  readonly workspaceId: string
  readonly roots: readonly string[]
  readonly actions: readonly string[]
  readonly fullAccess: boolean
  readonly protectedResources: readonly ProtectedResource[]
  readonly terminalScopeKey: string
  deadline: number
  timer: NodeJS.Timeout
  readonly controllers: Set<AbortController>
}

export type RootValidator = (
  principal: PairRecord,
  roots: readonly string[],
  fullAccess: boolean,
  actions: readonly string[],
  extraProtected: readonly ProtectedResource[]
) => Promise<readonly string[]>

/** Ephemeral grants are fenced by this boot; each scope must be synchronized before installation. */
export class ExecutionGrants {
  readonly bootId = randomUUID()
  #policyGeneration = 0
  #grants = new Map<string, ExecutionGrant>()
  readonly #processes = new Map<AbortController, ExecutionGrant>()
  #scopes = new Map<string, number>()

  constructor(readonly access: ExecutorAccess, readonly validateRoots: RootValidator) {}

  async install(principal: PairRecord, request: Value): Promise<Value> {
    if (request.executor_boot_id !== this.bootId) throw denied('EXECUTOR_BOOT_CHANGED')
    const scopeId = required(request.scope_id), scopeEpoch = version(request.scope_epoch)
    this.#checkScope(principal.client_id, scopeId, scopeEpoch)
    const projectId = optional(request.project_id)
    if (!principal.project_ids.includes('*') && (!projectId || !principal.project_ids.includes(projectId))) throw denied('PROJECT_NOT_AUTHORIZED')
    const actions = list(request.allowed_actions, 64)
    if (actions.length === 0 || actions.some(action => !principal.permissions.includes(RPC_PERMISSIONS[action] ?? ''))) throw denied('EXECUTOR_ACTION_DENIED')
    const fullAccess = request.full_access === true
    if (fullAccess && !principal.permissions.includes('host.full_access')) throw denied('EXECUTOR_FULL_ACCESS_DENIED')
    const ttl = duration(request.ttl_ms)
    const generation = this.#policyGeneration
    const protectedFiles = list(request.protected_paths ?? [], 256)
    const protectedDirectories = list(request.protected_directories ?? [], 256)
    const families = list(request.protected_file_families ?? [], 256)
    const paths = [...protectedFiles, ...protectedDirectories, ...families]
    if (paths.length > 256 || paths.some(path => !isAbsolute(path) || path.length > 4096)) throw denied('PROTECTED_RESOURCE_INVALID')
    for (const path of paths) {
      try { validateCallerPath(path, fullAccess) } catch { throw denied('PROTECTED_RESOURCE_INVALID') }
    }
    const protectedResources = await resolveProtectedResources([
      ...families.map(path => ({ path, kind: 'file_family' as const })),
      ...protectedFiles.map(path => ({ path, kind: 'file' as const })),
      ...protectedDirectories.map(path => ({ path, kind: 'directory' as const }))
    ])
    const requestedRoots = list(request.workspace_paths, 64)
    const roots = await this.validateRoots(principal, requestedRoots, fullAccess, actions, protectedResources)
    this.access.current(principal.client_id, principal.auth_epoch)
    this.#checkScope(principal.client_id, scopeId, scopeEpoch)
    if (generation !== this.#policyGeneration) throw denied('POLICY_CHANGED')
    if (this.#grants.size >= 4096) throw serviceError('Grant capacity reached.', grpc.status.RESOURCE_EXHAUSTED)
    const id = randomUUID()
    const taskId = optional(request.task_id)
    const agentId = optional(request.agent_id)
    const workspaceId = optional(request.workspace_id)
    const terminalScopeKey = JSON.stringify([principal.client_id, principal.auth_epoch, projectId, taskId, agentId, workspaceId, roots])
    const grant: ExecutionGrant = {
      id, owner: principal.client_id, ownerEpoch: principal.auth_epoch, coreBootId: required(request.core_boot_id),
      scopeId, scopeEpoch, runId: required(request.run_id), projectId, taskId, agentId, workspaceId,
      roots, actions, fullAccess, protectedResources, terminalScopeKey,
      deadline: performance.now() + ttl, timer: setTimeout(() => this.#remove(id), ttl), controllers: new Set()
    }
    grant.timer.unref()
    this.#grants.set(id, grant)
    return this.#response(grant)
  }

  renew(principal: PairRecord, request: Value, coreBootId?: string): Value {
    const grant = this.get(principal, required(request.grant_id), coreBootId)
    if (version(request.scope_epoch) !== grant.scopeEpoch) throw denied('SCOPE_REVOKED')
    const ttl = duration(request.ttl_ms)
    const deadline = performance.now() + ttl
    if (deadline <= grant.deadline) return this.#response(grant)
    grant.deadline = deadline
    clearTimeout(grant.timer)
    grant.timer = setTimeout(() => this.#remove(grant.id), ttl)
    grant.timer.unref()
    return this.#response(grant)
  }

  // The grant authorizes launch. Its transport lease can expire while the
  // command runs, but explicit owner and scope revocation always reach it.
  trackProcess(grant: ExecutionGrant, controller: AbortController): () => void {
    this.assert(grant, 'RunCommand')
    this.#processes.set(controller, grant)
    return () => { this.#processes.delete(controller) }
  }

  #stopProcesses(matches: (grant: ExecutionGrant) => boolean): number {
    let stopped = 0
    for (const [controller, grant] of this.#processes) {
      if (controller.signal.aborted || !matches(grant)) continue
      stopped++
      controller.abort(new Error('Command authorization revoked.'))
    }
    return stopped
  }

  revoke(principal: PairRecord, scopeId: string, epoch: number): Value {
    required(scopeId); version(epoch)
    const key = `${principal.client_id}\n${scopeId}`, old = this.#scopes.get(key)
    if (old === undefined && this.#scopes.size >= 4096) throw serviceError('Authorization scope capacity reached.', grpc.status.RESOURCE_EXHAUSTED)
    if (old !== undefined && epoch < old) throw denied('SCOPE_VERSION_STALE')
    this.#scopes.set(key, epoch)
    let cancelled = this.#stopProcesses(grant => grant.owner === principal.client_id && grant.scopeId === scopeId && grant.scopeEpoch < epoch)
    for (const grant of this.#grants.values()) if (grant.owner === principal.client_id && grant.scopeId === scopeId && grant.scopeEpoch < epoch) {
      cancelled += grant.controllers.size; this.#remove(grant.id)
    }
    return { executor_boot_id: this.bootId, scope_epoch: epoch, cancelled_operations: cancelled }
  }

  revokeOwner(owner: string, forgetScopes = false): void {
    this.#stopProcesses(grant => grant.owner === owner)
    for (const grant of this.#grants.values()) if (grant.owner === owner) this.#remove(grant.id)
    if (forgetScopes) for (const key of this.#scopes.keys()) if (key.startsWith(`${owner}\n`)) this.#scopes.delete(key)
  }

  policyChanged(): void {
    this.#policyGeneration++
    this.#stopProcesses(() => true)
    for (const id of this.#grants.keys()) this.#remove(id)
  }

  get(principal: PairRecord, id: string, coreBootId?: string): ExecutionGrant {
    const grant = this.#grants.get(id)
    if (!grant || grant.owner !== principal.client_id) throw denied('GRANT_INVALID')
    if (coreBootId !== undefined && coreBootId !== grant.coreBootId) throw denied('CORE_BOOT_MISMATCH')
    this.assert(grant)
    return grant
  }

  assert(grant: ExecutionGrant, method?: string): void {
    const principal = this.access.current(grant.owner, grant.ownerEpoch)
    this.#checkScope(grant.owner, grant.scopeId, grant.scopeEpoch)
    if (this.#grants.get(grant.id) !== grant || performance.now() >= grant.deadline) throw denied('GRANT_EXPIRED')
    if (method && (!grant.actions.includes(method) || !principal.permissions.includes(RPC_PERMISSIONS[method] ?? ''))) throw denied('EXECUTOR_ACTION_DENIED')
    if (!principal.project_ids.includes('*') && (!grant.projectId || !principal.project_ids.includes(grant.projectId))) throw denied('PROJECT_NOT_AUTHORIZED')
    if (grant.fullAccess && !principal.permissions.includes('host.full_access')) throw denied('EXECUTOR_FULL_ACCESS_DENIED')
  }

  bind(grant: ExecutionGrant, method: string, request: Value, controller: AbortController): { readonly request: Value; readonly release: () => void } {
    this.assert(grant, method)
    if (request.full_access === true && !grant.fullAccess) throw denied('EXECUTOR_FULL_ACCESS_DENIED')
    if (request.workspace_id && request.workspace_id !== grant.workspaceId) throw denied('WORKSPACE_NOT_AUTHORIZED')
    if (request.project_id && request.project_id !== grant.projectId) throw denied('PROJECT_NOT_AUTHORIZED')
    if (request.task_id && request.task_id !== grant.taskId) throw denied('TASK_NOT_AUTHORIZED')
    if ('workspace_paths' in request && grant.roots.length === 0 && method !== 'OpenInFileManager') throw denied('WORKSPACE_NOT_AUTHORIZED')
    grant.controllers.add(controller)
    return { request: 'workspace_paths' in request ? { ...request, workspace_paths: grant.roots } : request, release: () => { grant.controllers.delete(controller) } }
  }

  close(): void {
    this.#stopProcesses(() => true)
    for (const id of this.#grants.keys()) this.#remove(id)
    this.#scopes.clear()
  }

  #checkScope(owner: string, scope: string, epoch: number): void {
    if (this.#scopes.get(`${owner}\n${scope}`) !== epoch) throw denied('SCOPE_NOT_SYNCHRONIZED')
  }

  #remove(id: string): void {
    const grant = this.#grants.get(id)
    if (!grant) return
    this.#grants.delete(id); clearTimeout(grant.timer)
    for (const controller of grant.controllers) controller.abort(new Error('Execution authorization expired or was revoked.'))
  }

  #response(grant: ExecutionGrant): Value {
    return { grant_id: grant.id, executor_boot_id: this.bootId, ttl_ms: Math.max(0, Math.ceil(grant.deadline - performance.now())) }
  }
}

function denied(code: string): grpc.ServiceError { return serviceError(code, grpc.status.PERMISSION_DENIED) }
function required(value: unknown): string { if (typeof value !== 'string' || !value || value.length > 256) throw serviceError('Invalid authorization identity.', grpc.status.INVALID_ARGUMENT); return value }
function optional(value: unknown): string { return value === undefined || value === '' ? '' : required(value) }
function version(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw serviceError('Invalid authorization version.', grpc.status.INVALID_ARGUMENT); return value as number }
function list(value: unknown, maxItems: number): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems || value.some(item => typeof item !== 'string')) {
    throw serviceError('Invalid authorization scope.', grpc.status.INVALID_ARGUMENT)
  }
  return value as string[]
}
function duration(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > 30000) throw denied('GRANT_EXPIRY_INVALID')
  return value as number
}
