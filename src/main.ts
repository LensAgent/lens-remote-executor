#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watch, type FSWatcher } from 'node:fs'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { componentIdentity } from './identity.js'
import { loopbackPeer, qualifiesForAutoApproval } from './access-policy.js'
import { WorkspaceFiles, writeAtomic, type PlannedChange } from './filesystem.js'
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
    const local = qualifiesForAutoApproval(client.kind, peer)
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
const files = new WorkspaceFiles(allowedParent)
// The Executor owns the file history, so it owns persistent state. Requires `git` on PATH: a
// write_file/edit_file whose change cannot be recorded fails instead of silently producing an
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

if (!loopback(host) && process.env.EXECUTOR_TLS_ENABLED !== 'true') throw new Error('TLS is required when the Executor listens outside loopback.')

// Set explicitly instead of inheriting @grpc/grpc-js's 4 MiB receive default: that default is what
// bounds write_file content, and it should be a decision rather than a library constant. Keep this
// in step with the same constant in lens-core's src/adapters/executor.ts.
const maxMessageBytes = 16 * 1024 * 1024
let stopping = false
const server = new grpc.Server({
  'grpc.max_receive_message_length': maxMessageBytes,
  'grpc.max_send_message_length': maxMessageBytes
})
server.addService(loaded.lens.executor.v1.Executor.service, {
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
  readFile: unary(async (request, signal) => ({
    ...await files.read(strings(request.workspace_paths), string(request.path), request.full_access === true, range(request.max_bytes, 65536, 4, 262144), {
      startLine: range(request.start_line, 1, 1, Number.MAX_SAFE_INTEGER),
      maxLines: range(request.max_lines, 2000, 1, 10000),
      offset: range(request.offset, 0, 0, Number.MAX_SAFE_INTEGER), textOnly: true, signal
    })
  })),
  viewImage: unary(async (request) => files.viewImage(strings(request.workspace_paths), string(request.path), request.full_access === true)),
  writeFile: unary(async (request) => {
    const digest = requestDigest(['writeFile', strings(request.workspace_paths), string(request.path), text(request.content), request.full_access === true])
    return history.once(string(request.workspace_id), string(request.call_id), digest, async () => {
      const replayed = await history.replay(string(request.workspace_id), string(request.call_id), digest)
      if (replayed !== null) return replayed
      // Resolved before the lock is taken so the key is the real file, not the spelling in the request.
      const target = await files.canonical(strings(request.workspace_paths), string(request.path), request.full_access === true)
      return history.serialize(target, async () => {
        const planned = await files.planWrite(strings(request.workspace_paths), string(request.path), text(request.content), request.full_access === true)
        return apply(request, planned, digest, { relative_path: planned.path, bytes: planned.after.byteLength })
      })
    })
  }),
  editFile: unary(async (request) => {
    const digest = requestDigest(['editFile', strings(request.workspace_paths), string(request.path), string(request.old_string), text(request.new_string), request.replace_all === true, request.full_access === true])
    return history.once(string(request.workspace_id), string(request.call_id), digest, async () => {
      const replayed = await history.replay(string(request.workspace_id), string(request.call_id), digest)
      if (replayed !== null) return replayed
      const target = await files.canonical(strings(request.workspace_paths), string(request.path), request.full_access === true)
      return history.serialize(target, async () => {
        const planned = await files.planEdit(strings(request.workspace_paths), string(request.path), string(request.old_string), text(request.new_string), request.replace_all === true, request.full_access === true)
        return apply(request, planned, digest, { relative_path: planned.path, replacements: planned.replacements, bytes: planned.after.byteLength })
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
  runCommand: unary(async (request, signal) => processResponse(await command(request, signal, false))),
  gitRun: unary(async (request, signal) => processResponse(await command(request, signal, true))),
  internetSearch: unary(async (request, signal) => internetSearch(string(request.query), positive(request.max_results, 5), signal)),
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
  chooseWorkspaceFolder: unary(async (_request, signal) => {
    const chosen = await chooseFolder(signal)
    if (chosen === null) return { cancelled: true, chosen_path: '', platform: process.platform }
    const result = await files.validateRoots([chosen])
    return { cancelled: false, chosen_path: result.paths[0] ?? '', platform: process.platform }
  })
})

const serverCredentials = await credentials()
await new Promise<void>((accept, reject) => {
  server.bindAsync(address, serverCredentials, (error) => error === null ? accept() : reject(error))
})
process.stdout.write(`lens-executor listening at ${address}\n`)

// The graceful stop a process manager is expected to use is the Shutdown RPC, not a signal. The
// signal handlers stay for an interactive terminal and for anything that does send one.
process.once('SIGINT', stopGracefully)
process.once('SIGTERM', stopGracefully)

function stopGracefully(): void {
  if (stopping) return
  stopping = true
  // The pair-file watcher holds no work open, but closing it keeps the shutdown tidy and symmetrical.
  access.close()
  server.tryShutdown(() => process.exit(0))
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


function unary(handler: (request: ObjectValue, signal: AbortSignal) => Promise<ObjectValue> | ObjectValue): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => {
    // Awaited rather than checked synchronously: approving a client on first contact writes the pair file, and
    // the handler must not run until that decision has been made.
    void (async () => {
      try {
        await access.authorize(call.metadata, call.getPeer())
      } catch (error) {
        callback(asServiceError(error, grpc.status.UNAUTHENTICATED), null)
        return
      }
      const controller = new AbortController()
      call.once('cancelled', () => controller.abort(new Error('RPC cancelled.')))
      void Promise.resolve(handler(call.request, controller.signal)).then(
        (response) => callback(null, response),
        (error: unknown) => callback(asServiceError(error, grpc.status.INVALID_ARGUMENT), null)
      )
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
async function apply(request: ObjectValue, planned: PlannedChange, digest: string, reply: ReplyValue): Promise<ReplyValue> {
  const record = await history.prepare(string(request.workspace_id), string(request.call_id), [{
    absolutePath: planned.path,
    rootPath: planned.root,
    before: planned.before,
    after: planned.after
  }], { digest, reply })
  try {
    await writeAtomic(planned.path, planned.after)
  } catch (error) {
    await history.markAborted(record)
    throw error
  }
  await history.markCommitted(record)
  return reply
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

async function command(request: ObjectValue, signal: AbortSignal, git: boolean): ReturnType<typeof runProcess> {
  const roots = (await files.validateRoots(strings(request.workspace_paths))).paths
  const fullAccess = request.full_access === true
  const cwd = await files.existing(roots, optionalString(request.cwd) ?? '.', fullAccess)
  const args = strings(request.args)
  if (git) await validateGitPaths(roots, cwd, args, fullAccess)
  return runProcess(
    git ? 'git' : string(request.command),
    args,
    cwd,
    positive(request.timeout_ms, 120000),
    positive(request.output_limit_bytes, 1048576),
    signal,
    git ? {} : stringRecord(request.env)
  )
}

async function validateGitPaths(roots: readonly string[], cwd: string, args: readonly string[], fullAccess: boolean): Promise<void> {
  const pathOptions = new Set(['-C', '--git-dir', '--work-tree', '--file', '--separate-git-dir'])
  const positional: string[] = []
  let subcommand: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === undefined) continue
    const direct = pathOptions.has(argument) ? args[index + 1] : undefined
    const inline = [...pathOptions].find((option) => option.startsWith('--') && argument.startsWith(`${option}=`))
    const value = direct ?? (inline === undefined ? undefined : argument.slice(inline.length + 1))
    if (value !== undefined) {
      await files.target(roots, isAbsolute(value) ? value : resolve(cwd, value), fullAccess)
      if (direct !== undefined) index += 1
      continue
    }
    if (subcommand === undefined && !argument.startsWith('-')) subcommand = argument
    else if (subcommand !== undefined && !argument.startsWith('-')) positional.push(argument)
  }
  if (subcommand === undefined || !gitCommands.has(subcommand)) throw new Error(`git subcommand '${subcommand ?? ''}' is not allowed.`)
  const target = subcommand === 'init' ? positional[0] : subcommand === 'clone' ? positional[1] : subcommand === 'worktree' && positional[0] === 'add' ? positional[1] : undefined
  if (target !== undefined) await files.target(roots, isAbsolute(target) ? target : resolve(cwd, target), fullAccess)
}

const gitCommands = new Set(['status', 'diff', 'log', 'show', 'branch', 'add', 'commit', 'checkout', 'switch', 'restore', 'stash', 'remote', 'fetch', 'pull', 'push', 'tag', 'reset', 'rev-parse', 'ls-files', 'blame', 'init', 'clone', 'config', 'worktree'])

async function internetSearch(query: string, limit: number, signal: AbortSignal): Promise<ObjectValue> {
  const apiKey = process.env.SEARCH_API_KEY
  if (apiKey === undefined || apiKey.length === 0) throw serviceError('Internet search is not configured.', grpc.status.FAILED_PRECONDITION)
  const url = new URL('https://api.search.brave.com/res/v1/web/search')
  url.searchParams.set('q', query)
  url.searchParams.set('count', String(Math.min(limit, 20)))
  const response = await fetch(url, { signal, headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey } })
  if (!response.ok) throw serviceError(`Search returned HTTP ${response.status}.`, grpc.status.UNAVAILABLE)
  const body = await response.json() as { web?: { results?: readonly { title?: string; url?: string; description?: string }[] } }
  return {
    provider: 'brave',
    results: (body.web?.results ?? []).slice(0, limit).map((entry) => ({ title: entry.title ?? '', url: entry.url ?? '', snippet: entry.description ?? '' }))
  }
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

async function chooseFolder(signal: AbortSignal): Promise<string | null> {
  const [command, args] = folderCommand()
  const result = await runProcess(command, args, allowedParent, 600000, 65536, signal)
  if (result.exitCode !== 0 || result.signal !== null) return null
  const value = result.stdout.trim()
  return value === '' || value === 'CANCELLED' ? null : value
}

function folderCommand(): readonly [string, readonly string[]] {
  if (process.platform === 'win32') {
    const initial = allowedParent.replaceAll("'", "''")
    const script = `Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.SelectedPath='${initial}'; if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}else{[Console]::Write('CANCELLED')}`
    return ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', script]]
  }
  if (process.platform === 'darwin') return ['osascript', ['-e', 'POSIX path of (choose folder)']]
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
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
    ? error as grpc.ServiceError
    : serviceError(error instanceof Error ? error.message : String(error), fallback)
}
