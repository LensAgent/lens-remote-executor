#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DirectoryPolicy, DirectoryPolicyError, directoryOperationPermissions } from './directory-policy.js'
import { spawn } from 'node:child_process'
import { readFile, mkdir, realpath, chmod } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { componentIdentity } from './identity.js'
import { AuditLog } from './audit.js'
import { queryAudit, AuditQueryError } from './audit-query.js'
import { loopbackPeer } from './access-policy.js'
import { ExecutorAccess, claimedClient, metadataText, type ClaimedClient, type PairRecord } from './authorization.js'
import { ExecutionGrants, RPC_PERMISSIONS, type ExecutionGrant } from './execution-grants.js'
import { WorkspaceFiles, ResourceBoundaryError, writeAtomic, resolveProtectedResources, type IgnoreStatus, type PlannedChange } from './filesystem.js'
import { EvidenceStore } from './evidence.js'
import { IdleMaintenance } from './idle-maintenance.js'
import { BusinessPolicyError, enforceBusinessPolicy, pathsOverlap } from './business-policy.js'
import { executePatch } from './patch-transaction.js'
import { fileError, type FileEdit } from './file-edits.js'
// A detached Executor outlives the program that started it and must not depend on that program's
// stdio pipes. Once the read end of an inherited stdout pipe closes, the next write raises EPIPE
// asynchronously as a stream `error` event -- try/catch around the write never sees it, and the
// default handling would end a healthy process. stdout is a startup courtesy, not a dependency.
process.stdout.on('error', () => undefined)
import { asServiceError, serviceError } from './rpc-errors.js'
import { runSearch, type Match } from './search-worker.js'
import { RequestError } from './request-error.js'
import { FileHistory, type ReplyValue } from './history.js'
import { runProcess, processEnvironment } from './execution/process.js'
import { CommandSession, ResourceSessions } from './execution/sessions.js'
import { commandLimits } from './execution/limits.js'
import { discoverShells, loadShellConfig, shellInvocation } from './execution/shells.js'
import { drainServer } from './shutdown.js'

type ObjectValue = Readonly<Record<string, unknown>>
type UnaryCall = grpc.ServerUnaryCall<ObjectValue, ObjectValue>
type Callback = grpc.sendUnaryData<ObjectValue>

// executor owns executor.proto (executor/proto/executor.proto). core keeps its own copy at
// core/proto/executor.proto since core and executor are independent, non-shared projects. If
// the RPC schema changes, mirror the change in core/proto/executor.proto.
const defaultProtoPath = resolve(dirname(fileURLToPath(import.meta.url)), '../proto/executor.proto')
const protoPath = process.env.EXECUTOR_PROTO_PATH === undefined ? defaultProtoPath : resolve(process.env.EXECUTOR_PROTO_PATH)
const definition = protoLoader.loadSync(protoPath, { keepCase: true, longs: Number, defaults: true, oneofs: true })
const loaded = grpc.loadPackageDefinition(definition) as unknown as {
  lens: { executor: { v1: { Executor: { service: grpc.ServiceDefinition } } } }
}
const host = process.env.EXECUTOR_HOST ?? '127.0.0.1'
const listenHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
const address = `${listenHost.includes(':') ? `[${listenHost}]` : listenHost}:${process.env.EXECUTOR_PORT ?? '50051'}`
const allowedParent = resolve(process.env.EXECUTOR_ALLOWED_PARENT_DIR ?? process.cwd())
const businessMode = process.env.EXECUTOR_BUSINESS_MODE === 'true'
const shellConfigPath = process.env.EXECUTOR_SHELL_CONFIG_PATH
const configuredShells = await loadShellConfig(shellConfigPath)
const policyPath = process.env.EXECUTOR_DIRECTORY_POLICY_PATH
const directoryPolicy = policyPath === undefined ? undefined : await DirectoryPolicy.load(policyPath, allowedParent)
const localFolderConsent = process.env.EXECUTOR_LOCAL_FOLDER_CONSENT === 'true'
if (localFolderConsent && (!['127.0.0.1', '::1', 'localhost'].includes(listenHost) || businessMode || directoryPolicy || process.env.EXECUTOR_AUTO_VERIFY === 'true')) {
  throw new Error('Local folder consent requires a loopback-only, verified desktop Executor without business mode or directory policy.')
}
const localGrantsPath = resolve(process.env.EXECUTOR_STATE_DIR ?? 'executor-state', 'local-folder-grants.json')
let localGrants: Record<string, string[]> = {}
if (localFolderConsent) {
  try {
    const value: unknown = JSON.parse(await readFile(localGrantsPath, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([id, roots]) => !id.startsWith('sha256:') || !Array.isArray(roots) || roots.some(root => typeof root !== 'string'))) throw new Error('Invalid local folder grants.')
    localGrants = value as Record<string, string[]>
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
let grantQueue = Promise.resolve()
if (process.env.EXECUTOR_BUSINESS_MODE !== undefined && !['true', 'false'].includes(process.env.EXECUTOR_BUSINESS_MODE)) {
  throw new Error('EXECUTOR_BUSINESS_MODE must be true or false.')
}
if (businessMode || directoryPolicy) {
  if (process.env.EXECUTOR_AUTO_VERIFY === 'true') throw new Error('Business mode requires client verification.')
  const parent = await realpath(allowedParent)
  for (const directory of [process.env.EXECUTOR_AUDIT_DIR ?? 'audit', process.env.EXECUTOR_EVIDENCE_DIR ?? 'evidence',
    process.env.EXECUTOR_STATE_DIR ?? 'executor-state', dirname(resolve(process.env.EXECUTOR_PAIR_PATH ?? 'config/pair.json')),
    ...(policyPath === undefined ? [] : [dirname(resolve(policyPath))])]) {
    await mkdir(resolve(directory), { recursive: true })
    if (pathsOverlap(parent, await realpath(resolve(directory)))) {
      throw new Error('Business mode requires audit, evidence, history and pairing directories outside the shared-file parent.')
    }
  }
}
const fileContext = new AsyncLocalStorage<WorkspaceFiles>()
const pairPath = resolve(process.env.EXECUTOR_PAIR_PATH ?? 'config/pair.json')
const protectedResources = await resolveProtectedResources([
  { path: pairPath, kind: 'file' },
  ...['', '-journal', '-wal', '-shm'].map(suffix => ({ path: `${pairPath}.lock.sqlite${suffix}`, kind: 'file' as const })),
  { path: `${pairPath}.lock`, kind: 'directory' },
  { path: `${pairPath}.lock.reaper`, kind: 'directory' },
  { path: `${pairPath}.staging`, kind: 'directory' },
  ...[process.env.EXECUTOR_STATE_DIR ?? 'executor-state', process.env.EXECUTOR_AUDIT_DIR ?? 'audit', process.env.EXECUTOR_EVIDENCE_DIR ?? 'evidence'].map(path => ({ path: resolve(path), kind: 'directory' as const })),
  ...[policyPath, shellConfigPath, process.env.EXECUTOR_TLS_KEY_FILE, process.env.EXECUTOR_TLS_CERT_FILE, process.env.EXECUTOR_TLS_CA_FILE]
    .filter((path): path is string => path !== undefined).map(path => ({ path: resolve(path), kind: 'file' as const }))
])
const defaultFiles = new WorkspaceFiles(allowedParent, undefined, [], [], () => undefined, protectedResources)
const files = new Proxy(defaultFiles, {
  get(_target, property) {
    const scoped = fileContext.getStore() ?? defaultFiles
    const value: unknown = Reflect.get(scoped, property)
    return typeof value === 'function' ? value.bind(scoped) as unknown : value
  }
})
// The Executor owns the file history, so it owns persistent state. Requires `git` on PATH: a
// edit_file/patch_file whose change cannot be recorded fails instead of silently producing an
// unrecorded change.
const stateDir = resolve(process.env.EXECUTOR_STATE_DIR ?? 'executor-state')
const maintenance = new IdleMaintenance()
const history = new FileHistory(stateDir, maintenance)
await history.lock()
await history.initialize()
const historyIdentity = await history.identity()
if (process.env.EXECUTOR_STATE_DIR === undefined) {
  // The default is relative to cwd, so starting the Executor from a different directory silently
  // produces an empty history and hides all earlier Calls. Say so rather than let it
  // look like the history was lost.
  process.stdout.write(`lens-executor file history at ${stateDir} (set EXECUTOR_STATE_DIR to pin it; the default follows the working directory)\n`)
}
const access = await ExecutorAccess.load(pairPath)
const authorizationContext = new AsyncLocalStorage<{ readonly grant: ExecutionGrant; readonly method: string }>()
const grants = new ExecutionGrants(access, async (principal, roots, fullAccess, actions) => {
  if (fullAccess && (directoryPolicy || localFolderConsent || businessMode)) throw serviceError('Full access is disabled by local policy.', grpc.status.PERMISSION_DENIED)
  for (const action of actions) {
    if (localFolderConsent && RPC_PERMISSIONS[action] === 'process.execute') throw serviceError('Local folder consent does not authorize process execution.', grpc.status.PERMISSION_DENIED)
    if (businessMode) enforceBusinessPolicy(action, { full_access: fullAccess })
    if (directoryPolicy) directoryOperationPermissions(action, { full_access: fullAccess })
  }
  if (roots.length === 0) return []
  const canonical = (await scopedFiles(principal).validateRoots(roots, false, actions.every(action => action === 'ValidateWorkspacePaths'))).paths
  if (directoryPolicy) for (const action of actions) for (const root of canonical) scopedFiles(principal, action, { full_access: fullAccess }).checkPermissions(root)
  return canonical
})
access.onRevoked = (clientId, forgetScopes) => grants.revokeOwner(clientId, forgetScopes)
if (directoryPolicy) directoryPolicy.onChanged = () => grants.policyChanged()
const auditDirectory = resolve(process.env.EXECUTOR_AUDIT_DIR ?? 'audit')
const audit = await AuditLog.create(auditDirectory, maintenance)
const evidence = new EvidenceStore(resolve(process.env.EXECUTOR_EVIDENCE_DIR ?? 'evidence'), maintenance)
await evidence.initialize()

if (!loopback(host) && process.env.EXECUTOR_TLS_ENABLED !== 'true') throw new Error('TLS is required when the Executor listens outside loopback.')

// Set explicitly instead of inheriting @grpc/grpc-js's 4 MiB receive default: that default is what
  // bounds file-edit content, and it should be a decision rather than a library constant. Keep this
// in step with the same constant in lens-core's src/adapters/executor.ts.
const maxMessageBytes = 16 * 1024 * 1024
let stopping = false
const commandSessions = new ResourceSessions<CommandSession>()
const commandControllers = new Set<AbortController>()
const activeProcesses = new Set<Promise<unknown>>()
const server = new grpc.Server({
  'grpc.max_concurrent_streams': 128,
  'grpc.max_receive_message_length': maxMessageBytes,
  'grpc.max_send_message_length': maxMessageBytes
})
server.addService(loaded.lens.executor.v1.Executor.service, {
  pairStart: control(call => access.start(call.metadata, call.getPeer())),
  pairConfirm: asyncControl(call => access.confirm(call.metadata, string(call.request.request_id))),
  pairStatus: control(call => access.status(call.metadata)),
  installGrant: asyncControl(call => {
    if (stopping) throw serviceError('Executor is stopping.', grpc.status.UNAVAILABLE)
    return grants.install(access.authenticate(call.metadata), call.request)
  }),
  renewGrant: control(call => grants.renew(access.authenticate(call.metadata), call.request, metadataText(call.metadata, 'x-lens-core-boot-id'))),
  revokeScope: control(call => grants.revoke(access.authenticate(call.metadata), string(call.request.scope_id), Number(call.request.scope_epoch))),
  queryTaskAudit: unary(async (request, _signal, clientId) => {
    if (clientId === undefined) throw serviceError('Audit queries require an authenticated Core.', grpc.status.PERMISSION_DENIED)
    try {
      return await queryAudit(auditDirectory, clientId, string(request.project_id), string(request.task_id),
        range(request.limit, 100, 1, 500), optionalString(request.cursor) ?? '', path => maintenance.touch(path))
    } catch (error) {
      if (!(error instanceof AuditQueryError)) throw error
      const code = error.reason === 'invalid_cursor' ? grpc.status.INVALID_ARGUMENT
        : error.reason === 'stale_cursor' ? grpc.status.FAILED_PRECONDITION
          : error.reason === 'integrity' ? grpc.status.DATA_LOSS
            : error.reason === 'limit' ? grpc.status.RESOURCE_EXHAUSTED : grpc.status.UNAVAILABLE
      throw serviceError(error.message, code)
    }
  }),
  health: unary(() => ({
    status: 'ok',
    allowed_parent_dir: allowedParent,
    // Reported so an operator or Core can tell that the file history store was replaced: a new
    // state_id with the same address means earlier history is unavailable.
    state_dir: historyIdentity.directory,
    state_id: historyIdentity.id,
    state_created_at: historyIdentity.createdAt
  })),
  // `control` rather than `unary`: both of these skip the pair check on purpose. See controlHandler.
  identity: control(() => ({ ...identitySummary(), status: 'ready' })),
  shutdown: control((call) => {
    requireLoopbackPeer(call.getPeer())
    // Reply first, stop after. A manager observes Stopped by polling, so a dropped acknowledgement
    // is indistinguishable from an RPC that does not exist, and the reported failure would send it
    // to a hard kill instead of a clean stop. tryShutdown drains in-flight calls, so scheduling it
    // after this tick lets the response leave first.
    setImmediate(() => { stopGracefully() })
    return { status: 'stopping', ...identitySummary() }
  }),
  readFile: unary(async (request, signal) => {
    const paths = strings(request.workspace_paths)
    const targets = request.files as ObjectValue[]
    let remaining = range(request.max_bytes, 65536, 4, 262144)
    const read = (target: ObjectValue) => files.read(paths, string(target.path), request.full_access === true, remaining, {
      startLine: range(target.start_line, 1, 1, Number.MAX_SAFE_INTEGER),
      maxLines: range(target.max_lines, 2000, 1, 10000),
      offset: range(target.offset, 0, 0, Number.MAX_SAFE_INTEGER), textOnly: true,
      directoryNulDelimited: target.directory_nul_delimited === true,
      ...(optionalString(target.directory_digest) ? { directoryDigest: string(target.directory_digest) } : {}), signal
    })
    if (!targets.length) return { ...await read(request) }
    if (targets.length > 128 || request.path || request.start_line || request.max_lines || request.offset || request.directory_digest || request.directory_nul_delimited) {
      throw new RequestError('Use either one path with range options or up to 128 files with individual ranges.')
    }
    const pages = []
    for (const target of targets) {
      if (remaining < 4) break
      const page = await read(target)
      pages.push(page)
      remaining -= Buffer.byteLength(page.content)
    }
    return { files: pages, truncated: pages.length < targets.length || pages.some(page => page.truncated) }
  }),
  viewImage: unary(async (request) => files.viewImage(strings(request.workspace_paths), string(request.path), request.full_access === true)),
  editFile: unary(async (request, signal) => {
    const edits = fileEdits(request.edits, string(request.path))
    const content = Object.hasOwn(request, 'content') ? text(request.content) : undefined
    const digest = requestDigest(['editFile', strings(request.workspace_paths), string(request.path), string(request.operation),
      JSON.stringify([content ?? null, edits]), request.full_access === true])
    return mutateFile(request, digest, signal, () =>
      files.planEdit(strings(request.workspace_paths), string(request.path), string(request.operation), content, edits, request.full_access === true))
  }),
  patchFile: unary(async (request, signal) => {
    const roots = strings(request.workspace_paths), fullAccess = request.full_access === true
    const patch = string(request.patch)
    const digest = requestDigest(['patchFile', roots, patch, fullAccess])
    return executePatch(files, history, roots, fullAccess, string(request.workspace_id), string(request.call_id), digest, patch,
      () => { signal.throwIfAborted(); assertAuthorization() })
  }),
  describeCallHistory: unary(async (request) => {
    const roots = strings(request.workspace_paths)
    const fullAccess = request.full_access === true
    const previewPath = optionalString(request.preview_path)
    const outcome = await history.describe(string(request.workspace_id), strings(request.call_ids), (path) => files.canonical(roots, path, fullAccess), previewPath)
    return {
      calls: outcome.calls.map((entry) => ({ call_id: entry.callId, found: entry.found, status: entry.status, sequence: entry.sequence, paths: entry.paths })),
      ...(outcome.preview === undefined ? {} : { preview: {
        path: outcome.preview.path, before_hash: outcome.preview.beforeHash, after_hash: outcome.preview.afterHash,
        before_text: outcome.preview.beforeText, after_text: outcome.preview.afterText, binary: outcome.preview.binary,
        truncated: outcome.preview.truncated, before_exists: outcome.preview.beforeExists, after_exists: outcome.preview.afterExists
      } })
    }
  }),
  deleteCallHistory: unary(async (request, signal) => {
    const result = await history.delete(string(request.workspace_id), strings(request.call_ids), () => { signal.throwIfAborted(); assertAuthorization() })
    return { deleted: result.deleted, missing: result.missing }
  }),
  glob: unary(async (request, signal) => runSearch(signal, match => search('glob', request, signal, match))),
  grep: unary(async (request, signal) => runSearch(signal, match => search('grep', request, signal, match))),
  runCommand: unary(command),
  listTerminalSessions: unary(() => {
    const grant = authorizationContext.getStore()?.grant
    if (!grant?.agentId) throw new RequestError('Listing commands requires an Agent.')
    return { sessions: commandSessions.list(grant).map(session => session.describe()) }
  }),
  listShells: unary(async (request, signal) => {
    await files.validateRoots(strings(request.workspace_paths))
    return discoverShells(signal, configuredShells)
  }),
  listAllowedParent: unary(async (request) => {
    const result = await files.browseParent(optionalString(request.path) ?? '.')
    return { allowed_parent_dir: result.parent, relative_path: result.path, entries: result.entries.filter((entry) => entry.isDirectory).map((entry) => ({ name: entry.name, is_directory: true })) }
  }),
  validateWorkspacePaths: unary(async (request) => {
    const result = await files.validateRoots(strings(request.workspace_paths), request.create_if_missing === true)
    return { resolved_paths: result.paths, created: result.created }
  }),
  openInFileManager: unary(async (request, signal) => {
    const roots = strings(request.workspace_paths)
    const target = roots.length === 0
      ? (await files.browseParent(optionalString(request.path) ?? '.')).path
      : await files.directory(roots, optionalString(request.path) ?? '.', request.full_access === true)
    const opened = roots.length === 0 ? resolve(allowedParent, target) : target
    await openFileManager(opened, signal)
    return { opened_path: opened, platform: process.platform }
  }),
  chooseWorkspaceFolder: unary(async (_request, signal, clientId) => {
    const chosen = await chooseFolder(signal, localFolderConsent)
    if (chosen === null) return { cancelled: true, chosen_path: '', platform: process.platform }
    if (localFolderConsent) {
      if (!clientId) throw serviceError('A verified Core identity is required.', grpc.status.PERMISSION_DENIED)
      const root = await realpath(chosen)
      const save = grantQueue.then(async () => {
        signal.throwIfAborted()
        const next = { ...localGrants, [clientId]: [...new Set([...(localGrants[clientId] ?? []), root])] }
        await mkdir(dirname(localGrantsPath), { recursive: true })
        await audit.append({ event_type: 'local_folder_consent_granted', client_id: clientId, path: root, permissions: ['list', 'read', 'search', 'write'], source: 'native_desktop_confirmation' })
        await writeAtomic(localGrantsPath, Buffer.from(JSON.stringify(next, null, 2)))
        await chmod(localGrantsPath, 0o600)
        localGrants = next
      })
      grantQueue = save.catch(() => undefined)
      await save
      return { cancelled: false, chosen_path: root, platform: process.platform }
    }
    const result = await files.validateRoots([chosen])
    return { cancelled: false, chosen_path: result.paths[0] ?? '', platform: process.platform }
  })
})

const serverCredentials = await credentials()
await new Promise<void>((accept, reject) => {
  server.bindAsync(address, serverCredentials, (error) => error === null ? accept() : reject(error))
})
process.stdout.write(`lens-executor listening at ${address}\n`)
maintenance.start(error => {
  const failures: unknown[] = error instanceof AggregateError ? error.errors : [error]
  for (const failure of failures) process.stderr.write(`Executor storage maintenance failed: ${failure instanceof Error ? failure.message : String(failure)}\n`)
})

// The graceful stop a process manager is expected to use is the Shutdown RPC, not a signal. The
// signal handlers stay for an interactive terminal and for anything that does send one.
process.once('SIGINT', stopGracefully)
process.once('SIGTERM', stopGracefully)

function stopGracefully(): void {
  if (stopping) return
  stopping = true
  // The pair-file watcher holds no work open, but closing it keeps the shutdown tidy and symmetrical.
  void drainServer(server, commandControllers, () => {
    process.stderr.write('EXECUTOR_SHUTDOWN_TIMEOUT: command cancellation requested; waiting for remaining operations to finish.\n')
  }).then(async () => {
    access.close()
    directoryPolicy?.close()
    grants.close()
    await Promise.allSettled(activeProcesses)
    commandSessions.clear()
    return maintenance.close()
  }).then(() => audit.close()).then(() => process.exit(0), () => process.exit(1))
}

/**
 * A control RPC, served without the client verification that `unary` applies.
 *
 * Identifying the process and stopping it are the two things a process manager has to do before it
 * could be a verified client, and while the Executor is unhealthy -- which is exactly when the pair
 * file may be the broken thing. Neither response carries a filesystem path or any client-identifying
 * value, so answering without verification discloses nothing the open port does not already imply.
 * That is also why these are separate messages instead of fields on Health, which does report paths
 * and does require verification.
 */
function control(handler: (call: UnaryCall) => ObjectValue): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => {
    try {
      callback(null, handler(call))
    } catch (error) {
      callback(asServiceError(error), null)
    }
  }
}

function asyncControl(handler: (call: UnaryCall) => Promise<ObjectValue>): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => { void Promise.resolve().then(() => handler(call)).then(response => callback(null, response), (error: unknown) => callback(asServiceError(error), null)) }
}

function identitySummary(): ObjectValue {
  const identity = componentIdentity()
  return {
    component: identity.component,
    software_version: identity.softwareVersion,
    protocols: { ...identity.protocols },
    protocol_digests: { ...identity.protocolDigests },
    pid: process.pid,
    executor_boot_id: grants.bootId
  }
}

function requireLoopbackPeer(peer: string): void {
  if (!loopbackPeer(peer)) throw serviceError('Shutdown may only be requested from the local machine.', grpc.status.PERMISSION_DENIED)
}

function requireAcceptingWork(): void {
  // Authorization and audit awaits may outlive the start of shutdown.
  if (stopping) throw serviceError('Executor is stopping.', grpc.status.UNAVAILABLE)
}

function assertAuthorization(): void {
  const context = authorizationContext.getStore()
  if (context) grants.assert(context.grant, context.method)
}

function scopedFiles(principal: PairRecord, method?: string, request: ObjectValue = {}): WorkspaceFiles {
  const directories = directoryPolicy?.authorize(principal.client_id)
  const permissions = directories === undefined || method === undefined ? [] : directoryOperationPermissions(method, request)
  return new WorkspaceFiles(allowedParent, directories, permissions, localFolderConsent ? localGrants[principal.client_id] ?? [] : [], assertAuthorization,
    [...protectedResources, ...(authorizationContext.getStore()?.grant.protectedResources ?? [])])
}


let rejectionWindowEnd = 0
let rejectionCount = 0

function unary(handler: (request: ObjectValue, signal: AbortSignal, clientId: string | undefined, rpc: UnaryCall) => Promise<ObjectValue> | ObjectValue): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => {
    // Awaited rather than checked synchronously: approving a client on first contact writes the pair file, and
    // the handler must not run until that decision has been made.
    void (async () => {
      if (stopping) { callback(serviceError('Executor is stopping.', grpc.status.UNAVAILABLE), null); return }
      const operationId = randomUUID()
      let claimed: ClaimedClient | null = null
      try { claimed = claimedClient(call.metadata) } catch { /* Invalid claims remain unauthenticated. */ }
      const context = Object.fromEntries(['task', 'project', 'workspace', 'agent', 'call'].map(name => {
        const value = call.metadata.get(`x-lens-${name}-id`)[0]
        return [`${name}_id`, typeof value === 'string' && /^[A-Za-z0-9:._-]{1,256}$/u.test(value) ? value : null]
      }))
      const base = {
        operation_id: operationId, rpc: call.getPath(), client_reported_context: context,
        claimed_client_id: claimed?.clientId ?? null, identity_assurance: 'pair_credential',
        // Do not persist commands, arguments, search patterns, file bodies, environment or error messages.
        requested_path: typeof call.request.path === 'string' ? call.request.path.slice(0, 4096) : null,
        full_access_requested: call.request.full_access === true
      }
      const record = async (event: Readonly<Record<string, unknown>>): Promise<boolean> => {
        try { await audit.append({ ...base, ...event }); return true }
        catch { callback(serviceError('Audit storage is unavailable; operation outcome may be unknown.', grpc.status.UNAVAILABLE), null); return false }
      }
      // Health probes are not business operations and would otherwise dominate the log.
      const audited = !call.getPath().endsWith('/Health')
      let principal: PairRecord
      try {
        principal = access.authenticate(call.metadata)
      } catch (error) {
        const now = performance.now()
        if (now >= rejectionWindowEnd) { rejectionWindowEnd = now + 1000; rejectionCount = 0 }
        if (audited && rejectionCount++ < 8 && !await record({ event_type: 'rpc_rejected', reason_code: 'CLIENT_NOT_VERIFIED', paired_client: false })) return
        callback(asServiceError(error), null)
        return
      }
      if (audited && !await record({ event_type: 'rpc_started' })) return
      const controller = new AbortController()
      const cancel = (): void => controller.abort(new Error('RPC cancelled.'))
      call.once('cancelled', cancel)
      if (call.cancelled) cancel()
      const method = call.getPath().split('/').at(-1) ?? ''
      if (method === 'RunCommand' || method === 'ChooseWorkspaceFolder') commandControllers.add(controller)
      let release: (() => void) | undefined
      try {
        requireAcceptingWork()
        let grant: ExecutionGrant | undefined
        let binding: ReturnType<ExecutionGrants['bind']> | undefined
        try {
          grant = method === 'Health' ? undefined : grants.get(principal, metadataText(call.metadata, 'x-lens-grant-id'), metadataText(call.metadata, 'x-lens-core-boot-id'))
          binding = grant === undefined ? undefined : grants.bind(grant, method, call.request, controller)
        } catch (error) {
          const failure = asServiceError(error)
          if (['GRANT_INVALID', 'GRANT_EXPIRED', 'SCOPE_NOT_SYNCHRONIZED'].includes(failure.details)) {
            throw serviceError(`EXECUTOR_PRE_DISPATCH:${failure.details}`, failure.code)
          }
          throw error
        }
        release = binding?.release
        const request = binding?.request ?? call.request
        if (audited && !await record({ event_type: 'rpc_admitted', access_check_passed: true, authenticated_client_id: principal.client_id, grant_id: grant?.id ?? null })) return
        if (localFolderConsent && call.request.full_access === true) throw serviceError('Local folder consent does not permit full-access bypass.', grpc.status.PERMISSION_DENIED)
        if (businessMode) enforceBusinessPolicy(method, request)
        const execute = (): Promise<ObjectValue> => fileContext.run(scopedFiles(principal, method, request), async () => {
          controller.signal.throwIfAborted()
          assertAuthorization()
          // Check before history idempotency replay too: revocation must not expose old write receipts.
          if (method === 'EditFile') await files.canonical(strings(request.workspace_paths), string(request.path), request.full_access === true)
          return handler(request, controller.signal, principal.client_id, call)
        })
        let response = await (grant === undefined ? execute() : authorizationContext.run({ grant, method }, execute))
        if (grant) grants.assert(grant, method)
        controller.signal.throwIfAborted()
        let receipt
        if (method === 'ReadFile' && Array.isArray(response.files)) {
          const bytes = Buffer.from(JSON.stringify(response.files))
          receipt = await evidence.capture(bytes, {
            scope: 'returned_text', offset: 0, next_offset: bytes.length,
            source_size_bytes: bytes.length, complete: !response.truncated
          })
        } else if (call.getPath().endsWith('/ReadFile')) {
          const bytes = Buffer.from(text(response.content), 'utf8')
          receipt = await evidence.capture(bytes, {
            scope: response.kind === 'directory' ? 'directory_listing' : 'returned_text',
            offset: Number(response.offset), next_offset: Number(response.next_offset),
            source_size_bytes: Number(response.size_bytes), complete: response.eof === true && response.offset === 0
          })
        } else if (call.getPath().endsWith('/ViewImage')) {
          const bytes = Buffer.from(text(response.data), 'base64')
          receipt = await evidence.capture(bytes, {
            scope: 'returned_image', offset: 0, next_offset: bytes.length,
            source_size_bytes: bytes.length, complete: true
          })
        }
        if (receipt !== undefined) response = { ...response, evidence: receipt }
        if (grant) grants.assert(grant, method)
        controller.signal.throwIfAborted()
        if (audited && !await record({ event_type: 'rpc_completed', access_check_passed: true, ...(receipt === undefined ? {} : { evidence: receipt }) })) return
        callback(null, response)
      } catch (error) {
        const denied = error instanceof ResourceBoundaryError || error instanceof BusinessPolicyError || error instanceof DirectoryPolicyError
        const failure = asServiceError(error, controller.signal.aborted)
        if (audited && !await record({ event_type: denied ? 'resource_denied' : 'rpc_failed', ...(denied ? { reason_code: error.reasonCode } : {}), grpc_code: failure.code, access_check_passed: true, cancelled: controller.signal.aborted })) return
        callback(failure, null)
      } finally {
        release?.()
        commandControllers.delete(controller)
        call.off('cancelled', cancel)
      }
    })()
  }
}

async function mutateFile(request: ObjectValue, digest: string, signal: AbortSignal, plan: () => Promise<PlannedChange>): Promise<ReplyValue> {
  const workspaceId = string(request.workspace_id)
  const callId = string(request.call_id)
  const roots = strings(request.workspace_paths)
  const canonical = (path: string) => files.canonical(roots, path, request.full_access === true)
  return history.once(workspaceId, callId, digest, async () => {
    const replay = await history.replay(workspaceId, callId, digest, canonical)
    if (replay !== null) return replay
    const target = await canonical(string(request.path))
    return history.serialize(target, async () => {
      signal.throwIfAborted()
      const planned = await plan()
      return apply(request, planned, digest, mutationReceipt(request, planned), signal)
    })
  })
}

// Record before writing, then confirm: a crash between the two leaves a PREPARED record, and
// because both object ids are known the outcome stays decidable by hashing the file later (see
// FileHistory.resolvePending). Recording after the write would lose the pre-change bytes for good.
//
// The reply is stored with the record so a retry that lost the response replays it (FileHistory.replay,
// which callers must consult *before* planning: planEdit on a retry would fail with "old_string was
// not found" because the first attempt already applied it).
async function apply(request: ObjectValue, planned: PlannedChange, digest: string, reply: ReplyValue, signal: AbortSignal): Promise<ReplyValue> {
  signal.throwIfAborted()
  assertAuthorization()
  const record = await history.prepare(string(request.workspace_id), string(request.call_id), [{
    absolutePath: planned.path,
    rootPath: planned.root,
    before: planned.before,
    after: planned.after
  }], { digest, reply })
  try {
    signal.throwIfAborted()
    assertAuthorization()
    if (reply.changed === true) await writeAtomic(planned.path, planned.after, planned.before === null, () => { signal.throwIfAborted(); assertAuthorization() })
  } catch (error) {
    await history.markAborted(record)
    throw error
  }
  await history.markCommitted(record)
  return reply
}

function mutationReceipt(request: ObjectValue, planned: PlannedChange): ReplyValue {
  const changed = planned.before === null || !planned.before.equals(planned.after)
  return { path: string(request.path), changed, units_applied: planned.unitsApplied, bytes_written: changed ? planned.after.byteLength : 0 }
}

function fileEdits(value: unknown, path: string): readonly FileEdit[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fileError('EDIT_INVALID', path, 'edits must be an array.')
  return value.map((entry: unknown, edit_index) => {
    if (typeof entry !== 'object' || entry === null || !('old_string' in entry) || typeof entry.old_string !== 'string'
      || !('new_string' in entry) || typeof entry.new_string !== 'string'
      || ('replace_all' in entry && typeof entry.replace_all !== 'boolean')) {
      fileError('EDIT_INVALID', path, 'Each edit requires old_string and new_string text.', { edit_index })
    }
    return { old_string: entry.old_string, new_string: entry.new_string, replace_all: 'replace_all' in entry && entry.replace_all === true }
  })
}

// Identifies the request that produced a change record. A retry of the same Call must produce the
// same digest, and a different Call with the same id must not: Core's Call arguments are immutable,
// so a mismatch is a bug or a forged request rather than a legitimate retry. A fixed field order
// makes JSON.stringify canonical enough here -- every element is a string, boolean or string array.
function requestDigest(fields: readonly (string | boolean | readonly string[])[]): string {
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex')
}

async function search(kind: 'glob' | 'grep', request: ObjectValue, signal: AbortSignal, match: Match): Promise<ObjectValue> {
  const paths = strings(request.workspace_paths)
  const fullAccess = request.full_access === true
  const globs = kind === 'glob' ? [...strings(request.patterns), request.pattern] : [...strings(request.include), request.glob]
  const include = globs.filter(Boolean).map(value => wildcard(string(value)))
  const exclude = strings(request.exclude).map(value => wildcard(string(value)))
  if (kind === 'glob' && !include.length) throw new RequestError('A glob pattern is required.')
  if (include.length > 256 || exclude.length > 128) throw new RequestError('Too many search patterns.')
  const maximum = range(request.max_results, 1000, 1, 10000)
  const maxBytes = range(request.max_bytes_per_file, Infinity, 4, 10485760)
  const mode = optionalString(request.output_mode) ?? 'content'
  if (!['content', 'files', 'count'].includes(mode)) throw new RequestError('Unknown grep output_mode.')
  const pattern = kind === 'grep' ? searchExpression(string(request.pattern), request.literal === true, request.case_insensitive === true, request.multiline === true) : null
  const context = range(request.context, 0, 0, 100)
  const before = range(request.before_context, request.before_context === 0 ? 0 : context, 0, 100)
  const after = range(request.after_context, request.after_context === 0 ? 0 : context, 0, 100)
  const matches: (string | ObjectValue)[] = []
  const reasons = new Set<string>()
  let count = 0
  let remainingBytes = maxMessageBytes - 256
  const statuses = new Set<IgnoreStatus>()
  let ignoredPath = false
  for await (const file of files.walk(paths, optionalString(request.path) ?? '.', request.include_hidden === true, fullAccess, {
    respectIgnore: request.include_ignored !== true, signal, onIgnoreStatus: status => statuses.add(status), onIgnoredPath: () => { ignoredPath = true }
  })) {
    signal.throwIfAborted()
    if ((include.length || exclude.length) && !(await match({ kind: 'path', include, exclude, path: file.relativePath })).hits) continue
    const path = file.absolutePath
    if (!pattern) {
      if (count === maximum) { reasons.add('max_results'); break }
      remainingBytes -= Buffer.byteLength(path) + 8
      if (remainingBytes < 0) { reasons.add('output_bytes'); break }
      matches.push(path)
      count++
      continue
    }
    const options = { pattern, path, mode, before, after, invert: request.invert_match === true, column: request.column === true,
      limit: maximum - count, byteLimit: remainingBytes }
    let offset = 0
    for (;;) {
      const size = Math.min(maxBytes - offset, 1024 * 1024)
      const page = await files.read(paths, path, fullAccess, size, { signal, offset })
      if (page.content.includes('\0')) break
      const stopped = !page.eof && (page.next_offset === offset || maxBytes - page.next_offset < 4)
      if (stopped) reasons.add('max_bytes_per_file')
      const last = page.eof || stopped
      const result = await match({ kind: 'content', options, first: offset === 0, last, text: page.content })
      if (last) {
        for (const row of result.rows) matches.push(row)
        remainingBytes -= result.bytes
        count += result.hits
        if (result.reason) reasons.add(result.reason)
        break
      }
      offset = page.next_offset
    }
    if (reasons.has('max_results') || reasons.has('output_bytes')) break
  }
  return { matches, count, truncated: reasons.size > 0, truncation_reasons: [...reasons], ...(pattern ? { output_mode: mode } : {}),
    gitignore_status: ignoreStatus(statuses), gitignore_path_ignored: ignoredPath }
}

function ignoreStatus(statuses: ReadonlySet<IgnoreStatus>): string {
  return statuses.size > 1 ? 'mixed' : statuses.values().next().value ?? 'not_checked'
}

async function command(request: ObjectValue, signal: AbortSignal, _client: string | undefined, rpc: UnaryCall): Promise<ObjectValue> {
  const grant = authorizationContext.getStore()?.grant
  if (!grant?.agentId) throw new RequestError('Command requires an authorized Agent.')
  const id = optionalString(request.session_id) ?? randomUUID()
  if (request.control === true) return commandSessions.get(id, grant).control(request)
  const limits = commandLimits(request)
  const roots = (await files.validateRoots(strings(request.workspace_paths))).paths
  const fullAccess = request.full_access === true
  const cwd = await files.existing(roots, optionalString(request.cwd) ?? '.', fullAccess)
  const script = string(request.command)
  const shellExecutablePath = string(request.shell_executable_path)
  const { command: executable, args } = await shellInvocation(shellExecutablePath, script, signal, configuredShells)
  signal.throwIfAborted()
  requireAcceptingWork()
  const session = new CommandSession(id, request.interactive === true, {
    launch_call_id: (optionalString(request.launch_call_id) ?? '').slice(0, 256),
    command: script.slice(0, 1024), command_truncated: script.length > 1024,
    shell_executable_path: shellExecutablePath.slice(0, 4096), cwd: cwd.slice(0, 4096),
    execution_limit_ms: limits.timeoutMs, output_limit_bytes: limits.outputLimitBytes
  }, () => {
    if (signal.aborted) return
    const metadata = new grpc.Metadata()
    metadata.set('x-lens-session-id', id)
    rpc.sendMetadata(metadata)
  })
  const controller = new AbortController()
  const release = grants.trackProcess(grant, controller)
  commandControllers.add(controller)
  let execution: ReturnType<typeof runProcess> | undefined
  let registered = false
  let keep = false
  try {
    commandSessions.add(id, grant, session)
    registered = true
    execution = runProcess(executable, args, cwd, limits.timeoutMs, limits.outputLimitBytes, controller.signal, stringRecord(request.env), session)
    activeProcesses.add(execution)
    const result = await execution
    if (result.startError !== null) throw new RequestError('Could not start the executable. Check its name and execute permission.', 'failed_precondition')
    session.finish(result)
    keep = !controller.signal.aborted
    return await session.control({ transcript: true })
  } finally {
    if (execution) activeProcesses.delete(execution)
    commandControllers.delete(controller)
    release()
    if (registered) commandSessions.finish(id, keep)
  }
}

async function openFileManager(path: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason
  const [command, args] = process.platform === 'win32' ? ['explorer.exe', [path]] as const : process.platform === 'darwin' ? ['open', [path]] as const : ['xdg-open', [path]] as const
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, { detached: true, env: processEnvironment(), shell: false, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      accept()
    })
  })
}

async function chooseFolder(signal: AbortSignal, consent = false): Promise<string | null> {
  const [command, args] = folderCommand(consent)
  const result = await runProcess(command, args, allowedParent, 600000, 65536, signal)
  if (result.cancelled) throw serviceError('Folder selection was cancelled before completion.', grpc.status.CANCELLED)
  if (result.timedOut) throw serviceError('Folder selection timed out. Please try again.', grpc.status.DEADLINE_EXCEEDED)
  if (result.startError !== null) throw serviceError('Could not start the native folder picker. Check that the desktop dialog utility is installed.', grpc.status.INTERNAL)
  if (result.exitCode !== 0 || result.signal !== null) {
    if (process.platform === 'darwin' && result.stderr.includes('(-128)')) return null
    if (process.platform === 'linux' && result.exitCode === 1) return null
    throw serviceError('The native folder picker failed. Make sure Executor is running in an interactive desktop session.', grpc.status.INTERNAL)
  }
  const value = result.stdout.trim()
  return value === '' || value === 'CANCELLED' ? null : value
}

function folderCommand(consent: boolean): readonly [string, readonly string[]] {
  if (process.platform === 'win32') {
    const initial = allowedParent.replaceAll("'", "''")
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.FormBorderStyle='None'; $owner.Width=1; $owner.Height=1; $owner.StartPosition='CenterScreen'; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose a Lens Workspace folder'; $d.SelectedPath='${initial}'; try { $owner.Show(); $owner.Activate(); if($d.ShowDialog($owner) -eq 'OK'){[Console]::Write($d.SelectedPath)}else{[Console]::Write('CANCELLED')} } finally { $d.Dispose(); $owner.Dispose() }`
    const confirmation = `$answer=[System.Windows.Forms.MessageBox]::Show($owner,('Allow Lens to list, read, search, create and edit files in this folder and its subfolders?'+[Environment]::NewLine+[Environment]::NewLine+$d.SelectedPath+[Environment]::NewLine+[Environment]::NewLine+'Only approve folders you trust Lens to access. This does not grant administrator privileges.'),'Allow Lens folder access?',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning,[System.Windows.Forms.MessageBoxDefaultButton]::Button2); if($answer -eq 'Yes'){[Console]::Write($d.SelectedPath)}else{[Console]::Write('CANCELLED')}`
    return ['powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', consent ? script.replace('[Console]::Write($d.SelectedPath)', confirmation) : script]]
  }
  if (process.platform === 'darwin') return ['osascript', ['-e', consent ? 'set chosenFolder to POSIX path of (choose folder)\ndisplay dialog "Allow Lens to list, read, search, create and edit files in this folder and its subfolders?" & return & return & chosenFolder buttons {"Cancel", "Allow"} default button "Cancel" cancel button "Cancel" with icon caution\nreturn chosenFolder' : 'POSIX path of (choose folder)']]
  if (consent) throw serviceError('Local folder consent currently requires Windows or macOS.', grpc.status.UNIMPLEMENTED)
  return ['zenity', ['--file-selection', '--directory', `--filename=${allowedParent}/`]]
}

async function credentials(): Promise<grpc.ServerCredentials> {
  if (process.env.EXECUTOR_TLS_ENABLED !== 'true') return grpc.ServerCredentials.createInsecure()
  const certPath = process.env.EXECUTOR_TLS_CERT_FILE
  const keyPath = process.env.EXECUTOR_TLS_KEY_FILE
  if (certPath === undefined || keyPath === undefined) throw new Error('Executor TLS certificate and key are required.')
  const [cert, key, ca] = await Promise.all([
    readFile(resolve(certPath)),
    readFile(resolve(keyPath)),
    process.env.EXECUTOR_TLS_CA_FILE === undefined ? Promise.resolve(null) : readFile(resolve(process.env.EXECUTOR_TLS_CA_FILE))
  ])
  return grpc.ServerCredentials.createSsl(ca, [{ cert_chain: cert, private_key: key }], ca !== null)
}

function wildcard(pattern: string): RegExp {
  if (Buffer.byteLength(pattern) > 4096) throw new RequestError('The glob pattern is too large.')
  const normalized = pattern.replaceAll('\\', '/')
  let braces = 0
  let source = normalized.includes('/') ? '^' : '^(?:.*/)?'
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]
    if (character === '*' && normalized[index + 1] === '*') {
      index += 1
      if (normalized[index + 1] === '/') {
        index += 1
        source += '(?:.*/)?'
      } else source += '.*'
    } else if (character === '*') source += '[^/]*'
    else if (character === '?') source += '[^/]'
    else if (character === '[' && normalized.indexOf(']', index + 2) !== -1) {
      const end = normalized.indexOf(']', index + 2)
      const chars = normalized.slice(index + 1, end).replace(/^!/u, '^')
      source += '(?!/)[' + chars + ']'
      index = end
    } else if (character === '{') { source += '(?:'; braces++ }
    else if (character === '}' && braces) { source += ')'; braces-- }
    else if (character === ',' && braces) source += '|'
    else source += (character ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  try { return new RegExp(source + '$', 'u') }
  catch { throw new RequestError('Invalid glob pattern.') }
}

function searchExpression(pattern: string, literal: boolean, insensitive: boolean, multiline: boolean): RegExp {
  if (Buffer.byteLength(pattern) > 4096) throw new RequestError('The grep pattern is too large.')
  try { return new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') : pattern, (insensitive ? 'iu' : 'u') + (multiline ? 'gms' : '')) }
  catch { throw new RequestError('The grep pattern is not a valid regular expression.') }
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new RequestError('A required string is missing.')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new RequestError('A required text value is missing.')
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function strings(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new RequestError('A string array is invalid.')
  return value as readonly string[]
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== 'string')) throw new RequestError('An environment map is invalid.')
  return value as Readonly<Record<string, string>>
}

function range(value: unknown, fallback: number, minimum: number, maximum: number): number {
  // Protobuf scalar fields omitted by a caller arrive as zero.
  if (value === undefined || value === 0) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new RequestError(`Expected an integer between ${minimum} and ${maximum}.`)
  return value
}

function loopback(value: string): boolean {
  const hostValue = value.toLowerCase().replace(/^\[|\]$/gu, '')
  return hostValue === 'localhost' || hostValue === '127.0.0.1' || hostValue === '::1'
}
