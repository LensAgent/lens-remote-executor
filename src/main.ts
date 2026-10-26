#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DirectoryPolicy, DirectoryPolicyError, directoryOperationPermissions } from './directory-policy.js'
import { spawn } from 'node:child_process'
import { readFile, rename, writeFile, mkdir, realpath, chmod } from 'node:fs/promises'
import { extractPdf } from './pdf.js'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watch, type FSWatcher } from 'node:fs'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { componentIdentity } from './identity.js'
import { AuditLog } from './audit.js'
import { queryAudit, AuditQueryError } from './audit-query.js'
import { loopbackPeer, qualifiesForAutoApproval } from './access-policy.js'
import { WorkspaceFiles, ResourceBoundaryError, writeAtomic, type PlannedChange } from './filesystem.js'
import { EvidenceStore } from './evidence.js'
import { IdleMaintenance } from './idle-maintenance.js'
import { BusinessPolicyError, enforceBusinessPolicy, pathsOverlap } from './business-policy.js'
import { FileOperationError, fileError, type FileEdit } from './file-edits.js'
// A detached Executor outlives the program that started it and must not depend on that program's
// stdio pipes. Once the read end of an inherited stdout pipe closes, the next write raises EPIPE
// asynchronously as a stream `error` event -- try/catch around the write never sees it, and the
// default handling would end a healthy process. stdout is a startup courtesy, not a dependency.
process.stdout.on('error', () => undefined)
import { FileHistory, type ReplyValue } from './history.js'
import { runProcess, processEnvironment } from './execution/process.js'

type ObjectValue = Readonly<Record<string, unknown>>
type UnaryCall = grpc.ServerUnaryCall<ObjectValue, ObjectValue>
type Callback = grpc.sendUnaryData<ObjectValue>

interface PairRecord {
  client_id: string
  client_kind: 'native' | 'browser'
  mac: string | null
  hardware_id: string | null
  browser_fingerprint: string | null
  isVerified: boolean
  label: string | null
  first_seen_at: string
  last_seen_at: string
}

/** What a caller claims to be, derived from its metadata alone and therefore not yet trusted. */
interface ClaimedClient {
  readonly clientId: string
  readonly kind: 'native' | 'browser'
  readonly mac: string | null
  readonly hardwareId: string | null
  readonly browserFingerprint: string | null
}

/**
 * Who may call the Executor.
 *
 * A caller on this machine that identifies itself as a native component is approved on first contact and
 * recorded as approved. The reasoning is about what the pair file can actually defend: a local process running
 * as this user could execute the same commands directly, so refusing it protects nothing, while the cases that
 * do matter -- a caller from another machine, and a browser -- still require a person to approve them.
 *
 * `native` is required as well as loopback because a web page can reach 127.0.0.1, and a browser fingerprint is
 * supplied by whatever is on the other end.
 *
 * An unknown caller that does not qualify is recorded unverified rather than merely refused. Without that there
 * was nothing for anyone to approve: the Executor never wrote this file, so its documented manual-approval path
 * could not be reached at all.
 *
 * A caller already recorded as unverified stays refused. Approval is a decision a person made, and revoking one
 * must not be undone by the next request.
 */
class ExecutorAccess {
  #records: Map<string, PairRecord>
  #writeTail: Promise<unknown> = Promise.resolve()
  #watcher: FSWatcher | undefined

  private constructor(readonly path: string, records: readonly PairRecord[], readonly autoVerify: boolean) {
    this.#records = new Map(records.map((entry) => [entry.client_id, entry]))
  }

  static async load(path: string): Promise<ExecutorAccess> {
    // Kept working for anyone who set it, though local components no longer need it.
    if (process.env.EXECUTOR_AUTO_VERIFY === 'true') return new ExecutorAccess(path, [], true)
    const access = new ExecutorAccess(path, await readPairFile(path), false)
    access.#watch()
    return access
  }

  /** Reloads when the file changes, so approving a client in a manager takes effect without a restart. */
  #watch(): void {
    try {
      this.#watcher = watch(dirname(this.path), (_event, filename) => {
        if (filename !== null && filename !== basename(this.path)) return
        this.#writeTail = this.#writeTail.then(async () => {
          this.#records = new Map((await readPairFile(this.path)).map((entry) => [entry.client_id, entry]))
        }).catch(() => undefined)
      })
      this.#watcher.unref()
    } catch {
      // Watching is a convenience; a platform that refuses it still works, it just needs a restart.
    }
  }

  close(): void {
    this.#watcher?.close()
    this.#watcher = undefined
  }

  async authorize(metadata: grpc.Metadata, peer: string): Promise<void> {
    if (this.autoVerify) return
    const client = claimedClient(metadata)
    if (client === null) throw serviceError('Executor client is not verified.', grpc.status.UNAUTHENTICATED)

    const record = this.#records.get(client.clientId)
    if (record !== undefined) {
      if (record.isVerified) return
      throw serviceError('Executor client is not verified.', grpc.status.UNAUTHENTICATED)
    }

    // First contact. `getPeer()` is the transport's own view of the connection and cannot be set by the caller,
    // which is why the decision rests on it rather than on anything in the metadata.
    const local = process.env.EXECUTOR_BUSINESS_MODE !== 'true' && process.env.EXECUTOR_DIRECTORY_POLICY_PATH === undefined && qualifiesForAutoApproval(client.kind, peer)
    await this.#record(client, local)
    if (local) return
    throw serviceError('Executor client is not verified.', grpc.status.UNAUTHENTICATED)
  }

  /** Appends a client, verified or not, one write at a time. */
  #record(client: ClaimedClient, verified: boolean): Promise<void> {
    const write = this.#writeTail.then(async () => {
      const records = [...await readPairFile(this.path)]
      if (records.some((entry) => entry.client_id === client.clientId)) {
        this.#records = new Map(records.map((entry) => [entry.client_id, entry]))
        return
      }
      if (records.length >= 4096) throw serviceError('The pair file reached its client limit.', grpc.status.RESOURCE_EXHAUSTED)
      const timestamp = new Date().toISOString()
      records.push({
        client_id: client.clientId,
        client_kind: client.kind,
        mac: client.mac,
        hardware_id: client.hardwareId,
        browser_fingerprint: client.browserFingerprint,
        isVerified: verified,
        // Says how it came to be approved, so a person reviewing the file can tell it apart from their own
        // decision and withdraw it.
        label: verified ? 'Approved automatically: local native client' : null,
        first_seen_at: timestamp,
        last_seen_at: timestamp
      })
      const source = `${JSON.stringify({ clients: records }, null, 2)}\n`
      if (Buffer.byteLength(source) > 1_048_576) throw serviceError('The pair file reached its size limit.', grpc.status.RESOURCE_EXHAUSTED)
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, source, 'utf8')
      await rename(temporary, this.path)
      this.#records = new Map(records.map((entry) => [entry.client_id, entry]))
    })
    this.#writeTail = write.catch(() => undefined)
    return write
  }
}

/** The client a caller claims to be, or null when it claims nothing recognisable. */
function claimedClient(metadata: grpc.Metadata): ClaimedClient | null {
  const kind = metadataText(metadata, 'x-lens-client-kind')
  if (kind === 'native') {
    const mac = normalizeMac(metadataText(metadata, 'x-lens-client-mac'))
    const hardwareId = metadataText(metadata, 'x-lens-hardware-id')
    return {
      clientId: `sha256:${createHash('sha256').update(`lens-client-id-v1\nkind=native\nmac=${mac}\nhardware_id_b64=${base64(hardwareId)}`).digest('hex')}`,
      kind: 'native',
      mac: mac === '' ? null : mac,
      hardwareId: hardwareId === '' ? null : hardwareId,
      browserFingerprint: null
    }
  }
  if (kind === 'browser') {
    const fingerprint = metadataText(metadata, 'x-lens-browser-fingerprint')
    return {
      clientId: `sha256:${createHash('sha256').update(`lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${base64(fingerprint)}`).digest('hex')}`,
      kind: 'browser',
      mac: null,
      hardwareId: null,
      browserFingerprint: fingerprint === '' ? null : fingerprint
    }
  }
  return null
}

/** Reads the pair file, treating a missing one as empty so a first run needs no setup. */
async function readPairFile(path: string): Promise<readonly PairRecord[]> {
  let source: string
  try {
    source = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
  const document = JSON.parse(source) as { clients?: readonly Partial<PairRecord>[] }
  const clients = document.clients ?? []
  const records: PairRecord[] = []
  for (const entry of clients) {
    const kind = entry.client_kind
    if (typeof entry.client_id !== 'string' || (kind !== 'native' && kind !== 'browser')) continue
    records.push({
      client_id: entry.client_id,
      client_kind: kind,
      mac: typeof entry.mac === 'string' ? entry.mac : null,
      hardware_id: typeof entry.hardware_id === 'string' ? entry.hardware_id : null,
      browser_fingerprint: typeof entry.browser_fingerprint === 'string' ? entry.browser_fingerprint : null,
      isVerified: entry.isVerified === true,
      label: typeof entry.label === 'string' ? entry.label : null,
      first_seen_at: typeof entry.first_seen_at === 'string' ? entry.first_seen_at : new Date().toISOString(),
      last_seen_at: typeof entry.last_seen_at === 'string' ? entry.last_seen_at : new Date().toISOString()
    })
  }
  return records
}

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
const address = `${host}:${process.env.EXECUTOR_PORT ?? '50051'}`
const allowedParent = resolve(process.env.EXECUTOR_ALLOWED_PARENT_DIR ?? process.cwd())
const businessMode = process.env.EXECUTOR_BUSINESS_MODE === 'true'
const policyPath = process.env.EXECUTOR_DIRECTORY_POLICY_PATH
const directoryPolicy = policyPath === undefined ? undefined : await DirectoryPolicy.load(policyPath, allowedParent)
const localFolderConsent = process.env.EXECUTOR_LOCAL_FOLDER_CONSENT === 'true'
if (localFolderConsent && (!['127.0.0.1', '::1', 'localhost'].includes(host) || businessMode || directoryPolicy || process.env.EXECUTOR_AUTO_VERIFY === 'true')) {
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
const defaultFiles = new WorkspaceFiles(allowedParent)
const files = new Proxy(defaultFiles, {
  get(_target, property) {
    const scoped = fileContext.getStore() ?? defaultFiles
    const value: unknown = Reflect.get(scoped, property)
    return typeof value === 'function' ? value.bind(scoped) as unknown : value
  }
})
// The Executor owns the file history, so it owns persistent state. Requires `git` on PATH: a
// edit_file/patch_file whose change cannot be recorded fails instead of silently producing an
// unrevertable change.
const stateDir = resolve(process.env.EXECUTOR_STATE_DIR ?? 'executor-state')
const history = new FileHistory(stateDir)
await history.lock()
const historyIdentity = await history.identity()
if (process.env.EXECUTOR_STATE_DIR === undefined) {
  // The default is relative to cwd, so starting the Executor from a different directory silently
  // produces an empty history and makes every earlier Call unrevertable. Say so rather than let it
  // look like the history was lost.
  process.stdout.write(`lens-executor file history at ${stateDir} (set EXECUTOR_STATE_DIR to pin it; the default follows the working directory)\n`)
}
const access = await ExecutorAccess.load(resolve(process.env.EXECUTOR_PAIR_PATH ?? 'config/pair.json'))
const auditDirectory = resolve(process.env.EXECUTOR_AUDIT_DIR ?? 'audit')
const maintenance = new IdleMaintenance()
const audit = await AuditLog.create(auditDirectory, maintenance)
const evidence = new EvidenceStore(resolve(process.env.EXECUTOR_EVIDENCE_DIR ?? 'evidence'), maintenance)
await evidence.initialize()

if (!loopback(host) && process.env.EXECUTOR_TLS_ENABLED !== 'true') throw new Error('TLS is required when the Executor listens outside loopback.')

// Set explicitly instead of inheriting @grpc/grpc-js's 4 MiB receive default: that default is what
  // bounds file-edit content, and it should be a decision rather than a library constant. Keep this
// in step with the same constant in lens-core's src/adapters/executor.ts.
const maxMessageBytes = 16 * 1024 * 1024
let stopping = false
const server = new grpc.Server({
  'grpc.max_receive_message_length': maxMessageBytes,
  'grpc.max_send_message_length': maxMessageBytes
})
server.addService(loaded.lens.executor.v1.Executor.service, {
  queryTaskAudit: unary(async (request, _signal, clientId) => {
    if (clientId === undefined || access.autoVerify) throw serviceError('Audit queries require a verified declared client.', grpc.status.PERMISSION_DENIED)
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
    // state_id with the same address means every earlier Call became unrevertable.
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
  readPdf: unary(async (request, signal) => {
    const start = range(request.start_page, 1, 1, 2000)
    const end = range(request.end_page, Math.min(2000, start + 9), 1, 2000)
    const max = range(request.max_chars, 60000, 100, 200000)
    if (end < start || end - start >= 20) throw new Error('Read 1 to 20 pages per request using start_page/end_page.')
    const bytes = await files.pdfBytes(strings(request.workspace_paths), string(request.path), request.full_access === true, signal)
    return { ...await extractPdf(bytes, start, end, max, signal, request.extract_tables === true) }
  }),
  readFile: unary(async (request, signal) => ({
    ...await files.read(strings(request.workspace_paths), string(request.path), request.full_access === true, range(request.max_bytes, 65536, 4, 262144), {
      startLine: range(request.start_line, 1, 1, Number.MAX_SAFE_INTEGER),
      maxLines: range(request.max_lines, 2000, 1, 10000),
      offset: range(request.offset, 0, 0, Number.MAX_SAFE_INTEGER), textOnly: true, signal
    })
  })),
  viewImage: unary(async (request) => files.viewImage(strings(request.workspace_paths), string(request.path), request.full_access === true)),
  editFile: unary(async (request, signal) => {
    const edits = fileEdits(request.edits, string(request.path))
    const content = Object.hasOwn(request, 'content') ? text(request.content) : undefined
    const digest = requestDigest(['editFile', strings(request.workspace_paths), string(request.path), string(request.operation),
      JSON.stringify([content ?? null, edits]), request.full_access === true])
    return history.once(string(request.workspace_id), string(request.call_id), digest, async () => {
      const replayed = await history.replay(string(request.workspace_id), string(request.call_id), digest)
      if (replayed !== null) return replayed
      const target = await files.canonical(strings(request.workspace_paths), string(request.path), request.full_access === true)
      return history.serialize(target, async () => {
        signal.throwIfAborted()
        const planned = await files.planEdit(strings(request.workspace_paths), string(request.path), string(request.operation), content, edits, request.full_access === true)
        return apply(request, planned, digest, mutationReceipt(request, planned), signal)
      })
    })
  }),
  patchFile: unary(async (request, signal) => {
    const digest = requestDigest(['patchFile', strings(request.workspace_paths), string(request.path), string(request.patch), request.full_access === true])
    return history.once(string(request.workspace_id), string(request.call_id), digest, async () => {
      const replayed = await history.replay(string(request.workspace_id), string(request.call_id), digest)
      if (replayed !== null) return replayed
      const target = await files.canonical(strings(request.workspace_paths), string(request.path), request.full_access === true)
      return history.serialize(target, async () => {
        signal.throwIfAborted()
        const planned = await files.planPatch(strings(request.workspace_paths), string(request.path), string(request.patch), request.full_access === true)
        return apply(request, planned, digest, mutationReceipt(request, planned), signal)
      })
    })
  }),
  describeCallHistory: unary(async (request) => {
    const roots = strings(request.workspace_paths)
    const fullAccess = request.full_access === true
    const outcome = await history.describe(string(request.workspace_id), strings(request.call_ids), (path) => files.target(roots, path, fullAccess))
    return {
      revertable: outcome.revertable,
      calls: outcome.calls.map((entry) => ({ call_id: entry.callId, found: entry.found, status: entry.status, sequence: entry.sequence, paths: entry.paths })),
      conflicts: outcome.conflicts.map((entry) => ({ call_id: entry.callId, path: entry.path, reason: entry.reason })),
      files: outcome.files.map((entry) => ({ path: entry.path, action: entry.action }))
    }
  }),
  deleteCallHistory: unary(async (request) => {
    const result = await history.delete(string(request.workspace_id), strings(request.call_ids))
    return { deleted: result.deleted, missing: result.missing }
  }),
  revertCall: unary(async (request) => {
    const roots = strings(request.workspace_paths)
    const fullAccess = request.full_access === true
    const outcome = await history.revert(
      string(request.workspace_id),
      strings(request.call_ids),
      string(request.call_id),
      request.force === true,
      (path) => files.target(roots, path, fullAccess)
    )
    return {
      calls: outcome.calls.map((entry) => ({ call_id: entry.callId, files: entry.files.map((file) => ({ path: file.path, action: file.action })) })),
      conflicts: outcome.conflicts.map((entry) => ({ call_id: entry.callId, path: entry.path, reason: entry.reason }))
    }
  }),
  glob: unary(async (request, signal) => glob(request, signal)),
  grep: unary(async (request, signal) => grep(request, signal)),
  browseProject: unary(async (request) => {
    const result = await files.browse(strings(request.workspace_paths), optionalString(request.path) ?? '.', request.full_access === true)
    return { relative_path: result.path, entries: result.entries.map((entry) => ({ name: entry.name, is_directory: entry.isDirectory })) }
  }),
  runCommand: unary(async (request, signal) => processResponse(await command(request, signal))),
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
      : (await files.browse(roots, optionalString(request.path) ?? '.', request.full_access === true)).path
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
  access.close()
  server.tryShutdown(() => {
    void maintenance.close().then(() => audit.close()).then(() => process.exit(0), () => process.exit(1))
  })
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
      callback(asServiceError(error, grpc.status.PERMISSION_DENIED), null)
    }
  }
}

function identitySummary(): ObjectValue {
  const identity = componentIdentity()
  return {
    component: identity.component,
    software_version: identity.softwareVersion,
    protocols: { ...identity.protocols },
    pid: process.pid
  }
}

function requireLoopbackPeer(peer: string): void {
  if (!loopbackPeer(peer)) throw serviceError('Shutdown may only be requested from the local machine.', grpc.status.PERMISSION_DENIED)
}


function unary(handler: (request: ObjectValue, signal: AbortSignal, clientId?: string) => Promise<ObjectValue> | ObjectValue): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => {
    // Awaited rather than checked synchronously: approving a client on first contact writes the pair file, and
    // the handler must not run until that decision has been made.
    void (async () => {
      const operationId = randomUUID()
      let claimed: ClaimedClient | null = null
      try { claimed = claimedClient(call.metadata) } catch { /* Invalid claims remain unauthenticated. */ }
      const context = Object.fromEntries(['task', 'project', 'workspace', 'agent', 'call'].map(name => {
        const value = call.metadata.get(`x-lens-${name}-id`)[0]
        return [`${name}_id`, typeof value === 'string' && /^[A-Za-z0-9:._-]{1,256}$/u.test(value) ? value : null]
      }))
      const base = {
        operation_id: operationId, rpc: call.getPath(), client_reported_context: context,
        claimed_client_id: claimed?.clientId ?? null, identity_assurance: directoryPolicy ? 'service_credential_required' : 'client_declared_pairing',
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
      if (audited && !await record({ event_type: 'rpc_started' })) return
      try {
        await access.authorize(call.metadata, call.getPeer())
      } catch (error) {
        if (audited && !await record({ event_type: 'rpc_rejected', reason_code: 'CLIENT_NOT_VERIFIED', paired_client: false })) return
        callback(asServiceError(error, grpc.status.UNAUTHENTICATED), null)
        return
      }
      const controller = new AbortController()
      call.once('cancelled', () => controller.abort(new Error('RPC cancelled.')))
      try {
        if (audited && !await record({ event_type: 'rpc_admitted', access_check_passed: true, client_verification_bypassed: access.autoVerify })) return
        const directories = await directoryPolicy?.authorize(claimed?.clientId, call.metadata.get('x-lens-core-credential')[0])
        if (directoryPolicy && audited && !await record({ event_type: 'directory_policy_authenticated', authenticated_client_id: claimed?.clientId })) return
        const method = call.getPath().split('/').at(-1) ?? ''
        if (localFolderConsent && call.request.full_access === true) throw serviceError('Local folder consent does not permit full-access bypass.', grpc.status.PERMISSION_DENIED)
        if (businessMode) enforceBusinessPolicy(method, call.request)
        const permissions = directories === undefined ? [] : directoryOperationPermissions(method, call.request)
        const scopedFiles = directories !== undefined ? new WorkspaceFiles(allowedParent, directories, permissions) : localFolderConsent ? new WorkspaceFiles(allowedParent, undefined, [], localGrants[claimed?.clientId ?? ''] ?? []) : defaultFiles
        let response = await fileContext.run(scopedFiles, async () => {
          // Check before history idempotency replay too: revocation must not expose old write receipts.
          if (directories !== undefined && permissions.includes('write')) await files.canonical(strings(call.request.workspace_paths), string(call.request.path), false)
          return handler(call.request, controller.signal, claimed?.clientId)
        })
        let receipt
        if (call.getPath().endsWith('/ReadFile')) {
          const bytes = Buffer.from(text(response.content), 'utf8')
          receipt = await evidence.capture(bytes, {
            scope: response.kind === 'directory' ? 'directory_listing' : 'returned_text',
            offset: Number(response.offset), next_offset: Number(response.next_offset),
            source_size_bytes: Number(response.size_bytes), complete: response.eof === true && response.offset === 0
          })
        } else if (call.getPath().endsWith('/ReadPdf')) {
          const bytes = Buffer.from(JSON.stringify({ file_hash: response.file_hash, pages: response.pages }), 'utf8')
          receipt = await evidence.capture(bytes, {
            scope: 'returned_text', offset: 0, next_offset: bytes.length,
            source_size_bytes: bytes.length, complete: false
          })
        } else if (call.getPath().endsWith('/ViewImage')) {
          const bytes = Buffer.from(text(response.data), 'base64')
          receipt = await evidence.capture(bytes, {
            scope: 'returned_image', offset: 0, next_offset: bytes.length,
            source_size_bytes: bytes.length, complete: true
          })
        }
        if (receipt !== undefined) response = { ...response, evidence: receipt }
        if (audited && !await record({ event_type: 'rpc_completed', access_check_passed: true, ...(receipt === undefined ? {} : { evidence: receipt }) })) return
        callback(null, response)
      } catch (error) {
        const denied = error instanceof ResourceBoundaryError || error instanceof BusinessPolicyError || error instanceof DirectoryPolicyError
        const failure = asServiceError(error, denied ? grpc.status.PERMISSION_DENIED : grpc.status.INVALID_ARGUMENT)
        if (audited && !await record({ event_type: denied ? 'resource_denied' : 'rpc_failed', ...(denied ? { reason_code: error.reasonCode } : {}), grpc_code: failure.code, access_check_passed: true, cancelled: controller.signal.aborted })) return
        callback(failure, null)
      }
    })()
  }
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
  const record = await history.prepare(string(request.workspace_id), string(request.call_id), [{
    absolutePath: planned.path,
    rootPath: planned.root,
    before: planned.before,
    after: planned.after
  }], { digest, reply })
  try {
    signal.throwIfAborted()
    if (reply.changed === true) await writeAtomic(planned.path, planned.after, planned.before === null)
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

async function glob(request: ObjectValue, signal: AbortSignal): Promise<ObjectValue> {
  const matcher = wildcard(string(request.pattern))
  const maximum = range(request.max_results, 1000, 1, 10000)
  const matches: string[] = []
  let truncated = false
  for await (const file of files.walk(strings(request.workspace_paths), optionalString(request.path) ?? '.', request.include_hidden === true, request.full_access === true)) {
    if (signal.aborted) throw signal.reason
    if (!matcher.test(file.relativePath)) continue
    if (matches.length === maximum) {
      truncated = true
      break
    }
    matches.push(file.absolutePath)
  }
  return { matches, count: matches.length, truncated }
}

async function grep(request: ObjectValue, signal: AbortSignal): Promise<ObjectValue> {
  const expression = searchExpression(string(request.pattern), request.literal === true, request.case_insensitive === true)
  const fileMatcher = optionalString(request.glob) === undefined ? null : wildcard(string(request.glob))
  const maximum = range(request.max_results, 1000, 1, 10000)
  const maxBytes = range(request.max_bytes_per_file, 1048576, 4, 10485760)
  const matches: ObjectValue[] = []
  let truncated = false
  for await (const file of files.walk(strings(request.workspace_paths), optionalString(request.path) ?? '.', request.include_hidden === true, request.full_access === true)) {
    if (signal.aborted) throw signal.reason
    if (fileMatcher !== null && !fileMatcher.test(file.relativePath)) continue
    const content = await files.read(strings(request.workspace_paths), file.absolutePath, request.full_access === true, maxBytes, { signal })
    truncated ||= content.truncated
    if (content.content.includes('\0')) continue
    for (const [index, line] of content.content.split(/\r?\n/u).entries()) {
      expression.lastIndex = 0
      if (!expression.test(line)) continue
      if (matches.length === maximum) {
        return { matches, count: matches.length, truncated: true }
      }
      matches.push({ path: file.absolutePath, line: index + 1, text: line })
    }
  }
  return { matches, count: matches.length, truncated }
}

async function command(request: ObjectValue, signal: AbortSignal): ReturnType<typeof runProcess> {
  const roots = (await files.validateRoots(strings(request.workspace_paths))).paths
  const fullAccess = request.full_access === true
  const cwd = await files.existing(roots, optionalString(request.cwd) ?? '.', fullAccess)
  const args = strings(request.args)
  return runProcess(
    string(request.command),
    args,
    cwd,
    positive(request.timeout_ms, 120000),
    positive(request.output_limit_bytes, 1048576),
    signal,
    stringRecord(request.env)
  )
}

function processResponse(result: Awaited<ReturnType<typeof runProcess>>): ObjectValue {
  if (result.startError !== null) throw new Error(result.startError)
  return {
    exit_code: result.exitCode,
    signal: result.signal ?? (result.timedOut ? 'TIMEOUT' : result.cancelled ? 'CANCELLED' : ''),
    stdout: result.stdout,
    stderr: result.stderr,
    duration_ms: Math.round(result.durationMs),
    stdout_truncated: result.stdoutTruncated,
    stderr_truncated: result.stderrTruncated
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
  const normalized = pattern.replaceAll('\\', '/')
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
    else source += (character ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`${source}$`, 'u')
}

function searchExpression(pattern: string, literal: boolean, insensitive: boolean): RegExp {
  if (Buffer.byteLength(pattern) > 4096) throw new Error('The grep pattern is too large.')
  return new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') : pattern, insensitive ? 'iu' : 'u')
}

function metadataText(metadata: grpc.Metadata, name: string): string {
  const value = metadata.get(name)[0]
  if (typeof value !== 'string' || value.length === 0) throw serviceError(`${name} is required.`, grpc.status.UNAUTHENTICATED)
  return value
}

function normalizeMac(value: string): string {
  const compact = value.toLowerCase().replaceAll('-', '').replaceAll(':', '')
  if (!/^[0-9a-f]{12}$/u.test(compact)) throw serviceError('Client MAC is invalid.', grpc.status.UNAUTHENTICATED)
  return compact.match(/.{2}/gu)?.join(':') ?? ''
}

function base64(value: string): string {
  return Buffer.from(value).toString('base64url')
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('A required string is missing.')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('A required text value is missing.')
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function strings(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new Error('A string array is invalid.')
  return value as readonly string[]
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== 'string')) throw new Error('An environment map is invalid.')
  return value as Readonly<Record<string, string>>
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function range(value: unknown, fallback: number, minimum: number, maximum: number): number {
  // Protobuf scalar fields omitted by a caller arrive as zero.
  if (value === undefined || value === 0) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Expected an integer between ${minimum} and ${maximum}.`)
  return value
}

function loopback(value: string): boolean {
  const hostValue = value.toLowerCase().replace(/^\[|\]$/gu, '')
  return hostValue === 'localhost' || hostValue === '127.0.0.1' || hostValue === '::1'
}

function serviceError(message: string, code: grpc.status): grpc.ServiceError {
  return Object.assign(new Error(message), { code, details: message, metadata: new grpc.Metadata() })
}

function asServiceError(error: unknown, fallback: grpc.status): grpc.ServiceError {
  if (error instanceof FileOperationError) return serviceError(JSON.stringify(error.details), fallback)
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
    ? error as grpc.ServiceError
    : serviceError(error instanceof Error ? error.message : String(error), fallback)
}
