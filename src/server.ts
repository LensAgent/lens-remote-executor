import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { loopbackPeer } from './access-policy.js'
import { openAudit } from './audit.js'
import { ExecutorAccess, metadataText, type PairRecord } from './authorization.js'
import { BusinessPolicyError, enforceBusinessPolicy } from './business-policy.js'
import { loadExecutorConfig, type ExecutorConfig } from './config.js'
import { chooseFolder, openFileManager } from './desktop.js'
import { DirectoryPolicy, DirectoryPolicyError, directoryOperationPermissions } from './directory-policy.js'
import { commandLimits } from './execution/limits.js'
import { discoverShells, loadShellConfig, shellInvocation } from './execution/shells.js'
import { TerminalManager } from './execution/terminal.js'
import { ExecutionGrants, RPC_PERMISSIONS, type ExecutionGrant } from './execution-grants.js'
import { ResourceBoundaryError, WorkspaceFiles, resolveProtectedResources, writeAtomic, type PlannedChange, type ProtectedResource } from './filesystem.js'
import { FileHistory, type ReplyValue } from './history.js'
import { componentIdentity } from './identity.js'
import { IdleMaintenance } from './idle-maintenance.js'
import { LocalFolderGrants } from './local-consent.js'
import { executePatch } from './patch-transaction.js'
import { pathKey } from './path-utils.js'
import { RequestError } from './request-error.js'
import type { RpcContext } from './rpc-context.js'
import { asServiceError, serviceError } from './rpc-errors.js'
import { fileEdits, optionalString, range, string, stringRecord, strings, text, type ObjectValue } from './rpc-validators.js'
import { globSearch, grepSearch } from './search.js'
import { drainServer } from './shutdown.js'

type UnaryCall = grpc.ServerUnaryCall<ObjectValue, ObjectValue>
type Callback = grpc.sendUnaryData<ObjectValue>

// Keep in step with the same constant in lens-core's src/adapters/executor.ts.
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024
const MAX_CALL_IDS = 1024
const MAX_WORKSPACE_PATHS = 64

export interface ExecutorServer {
  readonly address: string
  stopGracefully(): void
}

export async function startExecutorServer(configOverride?: ExecutorConfig): Promise<ExecutorServer> {
  const config = configOverride ?? await loadExecutorConfig()
  const definition = protoLoader.loadSync(config.protoPath, { keepCase: true, longs: Number, defaults: true, oneofs: true })
  const loaded = grpc.loadPackageDefinition(definition) as unknown as {
    lens: { executor: { v1: { Executor: { service: grpc.ServiceDefinition } } } }
  }

  const configuredShells = await loadShellConfig(config.shellConfigPath)
  const directoryPolicy = config.directoryPolicyPath === undefined
    ? undefined
    : await DirectoryPolicy.load(config.directoryPolicyPath, config.allowedParent)
  const localGrants = await LocalFolderGrants.load(config.stateDir, config.localFolderConsent)
  const baseProtectedResources = await resolveProtectedResources(config.protectedResources)
  const canonicalAllowedParent = realpath(config.allowedParent)
  // Prevent an unhandled rejection if allowedParent is momentarily unreachable at startup.
  void canonicalAllowedParent.catch(() => undefined)

  const maintenance = new IdleMaintenance()
  const history = new FileHistory(config.stateDir, maintenance)
  await history.lock()
  await history.initialize()
  const historyIdentity = await history.identity()
  if (!config.stateDirExplicit) {
    process.stdout.write(`lens-executor file history at ${config.stateDir} (set EXECUTOR_STATE_DIR to pin it; the default follows the working directory)\n`)
  }

  const access = await ExecutorAccess.load(config.pairPath)
  const audit = await openAudit(config.auditConfigPath, config.auditDir)
  const terminals = new TerminalManager()

  function createScopedFiles(
    principal: PairRecord,
    authorize: () => void,
    method?: string,
    request: ObjectValue = {},
    extraProtected: readonly ProtectedResource[] = []
  ): WorkspaceFiles {
    const directories = directoryPolicy?.authorize(principal.client_id)
    const permissions = directories === undefined || method === undefined ? [] : directoryOperationPermissions(method, request)
    return new WorkspaceFiles(
      config.allowedParent,
      directories,
      permissions,
      config.localFolderConsent ? localGrants.rootsFor(principal.client_id) : [],
      authorize,
      extraProtected.length === 0 ? baseProtectedResources : [...baseProtectedResources, ...extraProtected],
      canonicalAllowedParent
    )
  }

  const grants = new ExecutionGrants(access, async (principal, roots, fullAccess, actions, extraProtected) => {
    if (fullAccess && (directoryPolicy || config.localFolderConsent || config.businessMode)) {
      throw serviceError('Full access is disabled by local policy.', grpc.status.PERMISSION_DENIED)
    }
    for (const action of actions) {
      if (config.localFolderConsent && RPC_PERMISSIONS[action] === 'process.execute') {
        throw serviceError('Local folder consent does not authorize process execution.', grpc.status.PERMISSION_DENIED)
      }
      if (config.businessMode) enforceBusinessPolicy(action, { full_access: fullAccess })
      if (directoryPolicy) directoryOperationPermissions(action, { full_access: fullAccess })
    }
    if (roots.length === 0) return []
    const canonical = (await createScopedFiles(principal, () => undefined, undefined, {}, extraProtected)
      .validateRoots(roots, false, actions.every(action => action === 'ValidateWorkspacePaths'))).paths
    if (directoryPolicy) {
      for (const action of actions) {
        const checker = createScopedFiles(principal, () => undefined, action, { full_access: fullAccess }, extraProtected)
        for (const root of canonical) checker.checkPermissions(root)
      }
    }
    return canonical
  })

  access.onRevoked = (clientId, forgetScopes) => {
    audit.record('security', 'client_revoked', { clientId })
    grants.revokeOwner(clientId, forgetScopes)
    terminals.clear(clientId)
  }
  if (directoryPolicy) {
    directoryPolicy.onChanged = () => {
      audit.record('security', 'policy_changed', {})
      grants.policyChanged()
      terminals.clear()
    }
  }

  let stopping = false
  const commandControllers = new Set<AbortController>()
  const activeProcesses = new Set<Promise<unknown>>()
  const server = new grpc.Server({
    'grpc.max_concurrent_streams': 128,
    'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
    'grpc.max_send_message_length': MAX_MESSAGE_BYTES
  })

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

  function shutdownSummary(): ObjectValue {
    const identity = componentIdentity()
    return {
      status: 'stopping',
      component: identity.component,
      software_version: identity.softwareVersion,
      protocols: { ...identity.protocols },
      protocol_digests: { ...identity.protocolDigests },
      pid: process.pid
    }
  }

  function requireAcceptingWork(): void {
    if (stopping) throw serviceError('Executor is stopping.', grpc.status.UNAVAILABLE)
  }

  function control(handler: (call: UnaryCall) => ObjectValue | Promise<ObjectValue>): (call: UnaryCall, callback: Callback) => void {
    return (call, callback) => {
      const method = call.getPath().split('/').at(-1) ?? ''
      void Promise.resolve().then(() => handler(call)).then(response => {
        if (method !== 'Identity' && method !== 'PairStatus') audit.record('security', method, { status: grpc.status.OK })
        callback(null, response)
      }, (error: unknown) => {
        const failure = asServiceError(error)
        audit.record('security', method, { status: failure.code })
        callback(failure, null)
      })
    }
  }

  let rejectionWindowEnd = 0
  let rejectionCount = 0

  function unary(handler: (request: ObjectValue, ctx: RpcContext) => Promise<ObjectValue> | ObjectValue): (call: UnaryCall, callback: Callback) => void {
    return (call, callback) => {
      void (async () => {
        if (stopping) { callback(serviceError('Executor is stopping.', grpc.status.UNAVAILABLE), null); return }
        const method = call.getPath().split('/').at(-1) ?? ''
        let principal: PairRecord
        try {
          principal = access.authenticate(call.metadata)
        } catch (error) {
          const now = performance.now()
          if (now >= rejectionWindowEnd) { rejectionWindowEnd = now + 1000; rejectionCount = 0 }
          if (rejectionCount++ < 8) audit.record('security', 'authentication_failed', { method })
          callback(asServiceError(error), null)
          return
        }
        const controller = new AbortController()
        const cancel = (): void => controller.abort(new Error('RPC cancelled.'))
        call.once('cancelled', cancel)
        if (call.cancelled) cancel()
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
          if (config.localFolderConsent && call.request.full_access === true) {
            throw serviceError('Local folder consent does not permit full-access bypass.', grpc.status.PERMISSION_DENIED)
          }
          if (config.businessMode) enforceBusinessPolicy(method, request)
          const assertAuthorization = (): void => {
            if (grant !== undefined) grants.assert(grant, method)
          }
          const files = createScopedFiles(principal, assertAuthorization, method, request, grant?.protectedResources ?? [])
          const ctx: RpcContext = { method, principal, grant, files, signal: controller.signal, rpc: call, assertAuthorization }
          controller.signal.throwIfAborted()
          assertAuthorization()
          const response = await handler(request, ctx)
          assertAuthorization()
          controller.signal.throwIfAborted()
          if (method !== 'Health') audit.record('rpc', method, { clientId: principal.client_id, status: grpc.status.OK })
          callback(null, response)
        } catch (error) {
          const denied = error instanceof ResourceBoundaryError || error instanceof BusinessPolicyError || error instanceof DirectoryPolicyError
          const failure = asServiceError(error, controller.signal.aborted)
          const security = denied || failure.code === grpc.status.PERMISSION_DENIED || failure.code === grpc.status.UNAUTHENTICATED
          audit.record(security ? 'security' : 'rpc', method, {
            clientId: principal.client_id,
            status: failure.code,
            reason: denied ? error.reasonCode : undefined
          })
          callback(failure, null)
        } finally {
          release?.()
          commandControllers.delete(controller)
          call.off('cancelled', cancel)
        }
      })()
    }
  }

  async function mutateFile(request: ObjectValue, ctx: RpcContext, digest: string, plan: () => Promise<PlannedChange>): Promise<ReplyValue> {
    const workspaceId = string(request.workspace_id)
    const callId = string(request.call_id)
    const roots = strings(request.workspace_paths, MAX_WORKSPACE_PATHS)
    const fullAccess = request.full_access === true
    const canonical = (path: string) => ctx.files.canonical(roots, path, fullAccess)
    // Check path permissions before history idempotency replay too: revocation must not expose old receipts.
    await canonical(string(request.path))
    return history.once(workspaceId, callId, async () => {
      const replay = await history.replay(workspaceId, callId, digest, canonical)
      if (replay !== null) return replay
      const target = await canonical(string(request.path))
      return history.serialize(target, async () => {
        ctx.signal.throwIfAborted()
        const planned = await plan()
        if (pathKey(planned.path) !== pathKey(target)) {
          throw new RequestError('Target path changed during edit planning.', 'conflict')
        }
        return applyEdit(request, ctx, planned, digest, mutationReceipt(request, planned))
      })
    })
  }

  async function applyEdit(request: ObjectValue, ctx: RpcContext, planned: PlannedChange, digest: string, reply: ReplyValue): Promise<ReplyValue> {
    ctx.signal.throwIfAborted()
    ctx.assertAuthorization()
    const record = await history.prepare(string(request.workspace_id), string(request.call_id), [{
      absolutePath: planned.path,
      rootPath: planned.root,
      before: planned.before,
      after: planned.after
    }], { digest, reply })
    try {
      ctx.signal.throwIfAborted()
      ctx.assertAuthorization()
      if (reply.changed === true) {
        await writeAtomic(planned.path, planned.after, planned.before === null, () => {
          ctx.signal.throwIfAborted()
          ctx.assertAuthorization()
        })
      }
    } catch (error) {
      await history.markAborted(record)
      throw error
    }
    await history.markCommitted(record)
    return reply
  }

  async function runCommand(request: ObjectValue, ctx: RpcContext): Promise<ObjectValue> {
    const grant = ctx.grant
    if (!grant?.agentId) throw new RequestError('Command requires an authorized Agent.')
    const id = string(request.terminal_id)
    if (request.action !== 'start') return terminals.control(id, grant, request, ctx.signal)
    const limits = commandLimits(request)
    const roots = (await ctx.files.validateRoots(strings(request.workspace_paths, MAX_WORKSPACE_PATHS))).paths
    const fullAccess = request.full_access === true
    const cwd = await ctx.files.directory(roots, optionalString(request.cwd) ?? '.', fullAccess)
    const script = string(request.command)
    const shellExecutablePath = string(request.shell_executable_path)
    const { command: executable, args } = await shellInvocation(
      shellExecutablePath, script, ctx.signal, configuredShells, request.tty === true || request.stdin_open === true
    )
    ctx.signal.throwIfAborted()
    requireAcceptingWork()
    ctx.assertAuthorization()
    const environment = stringRecord(request.env)
    const terminal = terminals.create(id, grant, {
      launch_call_id: string(request.launch_call_id).slice(0, 256),
      command: script.slice(0, 1024),
      command_truncated: script.length > 1024,
      shell_executable_path: shellExecutablePath.slice(0, 4096),
      cwd: cwd.slice(0, 4096),
      execution_limit_ms: limits.timeoutMs,
      output_limit_bytes: limits.outputLimitBytes
    }, request)
    const controller = new AbortController()
    let releaseProcess: () => void
    try {
      releaseProcess = grants.trackProcess(grant, controller)
    } catch (error) {
      terminals.discard(terminal)
      throw error
    }
    commandControllers.add(controller)
    const execution = terminal.run(executable, args, cwd, environment, controller.signal).finally(() => {
      activeProcesses.delete(execution)
      commandControllers.delete(controller)
      releaseProcess()
      if (controller.signal.aborted) terminal.close()
      terminals.forgetClosed(terminal)
    })
    activeProcesses.add(execution)
    const response = await terminal.started()
    if (!ctx.signal.aborted) {
      const metadata = new grpc.Metadata()
      metadata.set('x-lens-terminal-id', id)
      ctx.rpc.sendMetadata(metadata)
    }
    return response
  }

  function stopGracefully(): void {
    if (stopping) return
    stopping = true
    const hardStop = setTimeout(() => {
      process.stderr.write('EXECUTOR_SHUTDOWN_FORCE: forcing gRPC shutdown after extended grace.\n')
      server.forceShutdown()
    }, 45_000)
    hardStop.unref()
    void drainServer(server, commandControllers, () => {
      process.stderr.write('EXECUTOR_SHUTDOWN_TIMEOUT: command cancellation requested; waiting for remaining operations to finish.\n')
    }).then(async () => {
      access.close()
      directoryPolicy?.close()
      grants.close()
      await Promise.race([
        Promise.allSettled(activeProcesses),
        new Promise<void>(resolveWait => setTimeout(resolveWait, 10_000).unref())
      ])
      terminals.clear()
      await maintenance.close()
      history.close()
    }).then(() => audit.close()).finally(() => clearTimeout(hardStop)).then(() => process.exit(0), () => process.exit(1))
  }

  server.addService(loaded.lens.executor.v1.Executor.service, {
    pairStart: control(call => access.start(call.metadata, call.getPeer())),
    pairConfirm: control(call => access.confirm(call.metadata, string(call.request.request_id))),
    pairStatus: control(call => access.status(call.metadata)),
    installGrant: control(call => {
      if (stopping) throw serviceError('Executor is stopping.', grpc.status.UNAVAILABLE)
      return grants.install(access.authenticate(call.metadata), call.request)
    }),
    renewGrant: control(call => grants.renew(access.authenticate(call.metadata), call.request, metadataText(call.metadata, 'x-lens-core-boot-id'))),
    revokeScope: control(call => {
      const principal = access.authenticate(call.metadata)
      const id = string(call.request.scope_id), epoch = Number(call.request.scope_epoch)
      const result = grants.revoke(principal, id, epoch)
      terminals.clear(principal.client_id, id, epoch)
      return result
    }),
    health: unary(() => ({
      status: 'ok',
      allowed_parent_dir: config.allowedParent,
      state_dir: historyIdentity.directory,
      state_id: historyIdentity.id,
      state_created_at: historyIdentity.createdAt
    })),
    identity: control(() => ({ ...identitySummary(), status: 'ready' })),
    shutdown: control((call) => {
      if (!loopbackPeer(call.getPeer())) {
        throw serviceError('Shutdown may only be requested from the local machine.', grpc.status.PERMISSION_DENIED)
      }
      setImmediate(() => { stopGracefully() })
      return shutdownSummary()
    }),
    readFile: unary(async (request, ctx) => {
      const paths = strings(request.workspace_paths, MAX_WORKSPACE_PATHS)
      const targets = request.files as ObjectValue[]
      let remaining = range(request.max_bytes, 65536, 4, 262144)
      const read = (target: ObjectValue) => ctx.files.read(paths, string(target.path), request.full_access === true, remaining, {
        startLine: range(target.start_line, 1, 1, Number.MAX_SAFE_INTEGER),
        maxLines: range(target.max_lines, 2000, 1, 10000),
        offset: range(target.offset, 0, 0, Number.MAX_SAFE_INTEGER),
        textOnly: true,
        directoryNulDelimited: target.directory_nul_delimited === true,
        ...(optionalString(target.directory_digest) ? { directoryDigest: string(target.directory_digest) } : {}),
        signal: ctx.signal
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
    viewImage: unary(async (request, ctx) => ctx.files.viewImage(strings(request.workspace_paths, MAX_WORKSPACE_PATHS), string(request.path), request.full_access === true)),
    editFile: unary(async (request, ctx) => {
      const paths = strings(request.workspace_paths, MAX_WORKSPACE_PATHS)
      const path = string(request.path)
      const operation = string(request.operation)
      const edits = fileEdits(request.edits, path)
      const content = Object.hasOwn(request, 'content') ? text(request.content) : undefined
      const fullAccess = request.full_access === true
      const digest = requestDigest(['editFile', paths, path, operation, JSON.stringify([content ?? null, edits]), fullAccess])
      return mutateFile(request, ctx, digest, () => ctx.files.planEdit(paths, path, operation, content, edits, fullAccess))
    }),
    patchFile: unary(async (request, ctx) => {
      const roots = strings(request.workspace_paths, MAX_WORKSPACE_PATHS), fullAccess = request.full_access === true
      const patch = string(request.patch)
      const digest = requestDigest(['patchFile', roots, patch, fullAccess])
      return executePatch(ctx.files, history, roots, fullAccess, string(request.workspace_id), string(request.call_id), digest, patch, () => {
        ctx.signal.throwIfAborted()
        ctx.assertAuthorization()
      })
    }),
    describeCallHistory: unary(async (request, ctx) => {
      const roots = strings(request.workspace_paths, MAX_WORKSPACE_PATHS)
      const fullAccess = request.full_access === true
      const previewPath = optionalString(request.preview_path)
      const outcome = await history.describe(
        string(request.workspace_id),
        strings(request.call_ids, MAX_CALL_IDS),
        (path) => ctx.files.canonical(roots, path, fullAccess),
        previewPath
      )
      return {
        calls: outcome.calls.map((entry) => ({ call_id: entry.callId, found: entry.found, status: entry.status, sequence: entry.sequence, paths: entry.paths })),
        ...(outcome.preview === undefined ? {} : {
          preview: {
            path: outcome.preview.path, before_hash: outcome.preview.beforeHash, after_hash: outcome.preview.afterHash,
            before_text: outcome.preview.beforeText, after_text: outcome.preview.afterText, binary: outcome.preview.binary,
            truncated: outcome.preview.truncated, before_exists: outcome.preview.beforeExists, after_exists: outcome.preview.afterExists
          }
        })
      }
    }),
    deleteCallHistory: unary(async (request, ctx) => {
      const result = await history.delete(string(request.workspace_id), strings(request.call_ids, MAX_CALL_IDS), () => {
        ctx.signal.throwIfAborted()
        ctx.assertAuthorization()
      })
      return { deleted: result.deleted, missing: result.missing }
    }),
    glob: unary(async (request, ctx) => globSearch(ctx.files, request, MAX_MESSAGE_BYTES, ctx.signal)),
    grep: unary(async (request, ctx) => grepSearch(ctx.files, request, MAX_MESSAGE_BYTES, ctx.signal)),
    runCommand: unary(runCommand),
    listTerminals: unary((_request, ctx) => {
      if (!ctx.grant?.agentId) throw new RequestError('Listing commands requires an Agent.')
      return { terminals: terminals.list(ctx.grant) }
    }),
    listShells: unary(async (request, ctx) => {
      await ctx.files.validateRoots(strings(request.workspace_paths, MAX_WORKSPACE_PATHS))
      return discoverShells(ctx.signal, configuredShells)
    }),
    listAllowedParent: unary(async (request, ctx) => {
      const result = await ctx.files.browseParent(optionalString(request.path) ?? '.')
      return {
        allowed_parent_dir: result.parent,
        relative_path: result.path,
        entries: result.entries.filter((entry) => entry.isDirectory).map((entry) => ({ name: entry.name, is_directory: true }))
      }
    }),
    validateWorkspacePaths: unary(async (request, ctx) => {
      const result = await ctx.files.validateRoots(strings(request.workspace_paths, MAX_WORKSPACE_PATHS), request.create_if_missing === true)
      return { resolved_paths: result.paths, created: result.created }
    }),
    openInFileManager: unary(async (request, ctx) => {
      const roots = strings(request.workspace_paths, MAX_WORKSPACE_PATHS)
      let opened: string
      if (roots.length === 0) {
        const browsed = await ctx.files.browseParent(optionalString(request.path) ?? '.')
        opened = resolve(browsed.parent, browsed.path)
      } else {
        opened = await ctx.files.directory(roots, optionalString(request.path) ?? '.', request.full_access === true)
      }
      await openFileManager(opened, ctx.signal)
      return { opened_path: opened, platform: process.platform }
    }),
    chooseWorkspaceFolder: unary(async (_request, ctx) => {
      const chosen = await chooseFolder(config.allowedParent, ctx.signal, config.localFolderConsent)
      if (chosen === null) return { cancelled: true, chosen_path: '', platform: process.platform }
      if (config.localFolderConsent) {
        const root = await localGrants.grant(
          ctx.principal.client_id,
          chosen,
          ctx.files.protectedResources,
          ctx.signal,
          ctx.assertAuthorization,
          () => audit.record('security', 'local_folder_consent_granted', { clientId: ctx.principal.client_id })
        )
        return { cancelled: false, chosen_path: root, platform: process.platform }
      }
      const result = await ctx.files.validateRoots([chosen])
      return { cancelled: false, chosen_path: result.paths[0] ?? '', platform: process.platform }
    })
  })

  const serverCredentials = await credentials(config)
  await new Promise<void>((accept, reject) => {
    server.bindAsync(config.address, serverCredentials, (error) => error === null ? accept() : reject(error))
  })
  process.stdout.write(`lens-executor listening at ${config.address}\n`)
  maintenance.start(error => {
    const failures: unknown[] = error instanceof AggregateError ? error.errors : [error]
    for (const failure of failures) {
      process.stderr.write(`Executor storage maintenance failed: ${failure instanceof Error ? failure.message : String(failure)}\n`)
    }
  })

  process.once('SIGINT', stopGracefully)
  process.once('SIGTERM', stopGracefully)
  return { address: config.address, stopGracefully }
}

function mutationReceipt(request: ObjectValue, planned: PlannedChange): ReplyValue {
  const changed = planned.before === null || !planned.before.equals(planned.after)
  return { path: string(request.path), changed, units_applied: planned.unitsApplied, bytes_written: changed ? planned.after.byteLength : 0 }
}

function requestDigest(fields: readonly (string | boolean | readonly string[])[]): string {
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex')
}

async function credentials(config: ExecutorConfig): Promise<grpc.ServerCredentials> {
  if (!config.tlsEnabled) return grpc.ServerCredentials.createInsecure()
  if (config.tlsCertFile === undefined || config.tlsKeyFile === undefined) {
    throw new Error('Executor TLS certificate and key are required.')
  }
  const [cert, key, ca] = await Promise.all([
    readFile(resolve(config.tlsCertFile)),
    readFile(resolve(config.tlsKeyFile)),
    config.tlsCaFile === undefined ? Promise.resolve(null) : readFile(resolve(config.tlsCaFile))
  ])
  return grpc.ServerCredentials.createSsl(ca, [{ cert_chain: cert, private_key: key }], ca !== null)
}
