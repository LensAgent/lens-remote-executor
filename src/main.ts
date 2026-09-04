import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { WorkspaceFiles } from './filesystem.js'
import { runProcess, processEnvironment } from './execution/process.js'

type ObjectValue = Readonly<Record<string, unknown>>
type UnaryCall = grpc.ServerUnaryCall<ObjectValue, ObjectValue>
type Callback = grpc.sendUnaryData<ObjectValue>

class ExecutorAccess {
  private constructor(readonly verified: ReadonlySet<string>, readonly autoVerify: boolean) {}

  static async load(path: string): Promise<ExecutorAccess> {
    if (process.env.EXECUTOR_AUTO_VERIFY === 'true') return new ExecutorAccess(new Set(), true)
    const document = JSON.parse(await readFile(path, 'utf8')) as { clients?: readonly { client_id?: string; isVerified?: boolean }[] }
    return new ExecutorAccess(new Set((document.clients ?? []).filter((entry) => entry.isVerified === true && typeof entry.client_id === 'string').map((entry) => entry.client_id as string)), false)
  }

  authorize(metadata: grpc.Metadata): void {
    if (this.autoVerify) return
    const kind = metadataText(metadata, 'x-lens-client-kind')
    const payload = kind === 'native'
      ? `lens-client-id-v1\nkind=native\nmac=${normalizeMac(metadataText(metadata, 'x-lens-client-mac'))}\nhardware_id_b64=${base64(metadataText(metadata, 'x-lens-hardware-id'))}`
      : kind === 'browser'
        ? `lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${base64(metadataText(metadata, 'x-lens-browser-fingerprint'))}`
        : ''
    const clientId = payload === '' ? '' : `sha256:${createHash('sha256').update(payload).digest('hex')}`
    if (!this.verified.has(clientId)) throw serviceError('Executor client is not verified.', grpc.status.UNAUTHENTICATED)
  }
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
const access = await ExecutorAccess.load(resolve(process.env.EXECUTOR_PAIR_PATH ?? 'config/pair.json'))
// Limits for the before/after Workspace tree snapshot taken around terminal_command_run/git_run
// (see snapshotAndRun below). A command can touch any number of files anywhere it likes, so this
// is the only way to discover what changed; both limits bound the snapshot's time and memory cost.
const snapshotMaxFiles = positive(Number(process.env.EXECUTOR_SNAPSHOT_MAX_FILES), 2000)
const snapshotMaxFileBytes = positive(Number(process.env.EXECUTOR_SNAPSHOT_MAX_FILE_BYTES), 1048576)

if (!loopback(host) && process.env.EXECUTOR_TLS_ENABLED !== 'true') throw new Error('TLS is required when the Executor listens outside loopback.')

const server = new grpc.Server()
server.addService(loaded.lens.executor.v1.Executor.service, {
  health: unary(() => ({ status: 'ok', allowed_parent_dir: allowedParent })),
  readFile: unary(async (request) => ({
    ...await files.read(strings(request.workspace_paths), string(request.path), request.full_access === true)
  })),
  writeFile: unary(async (request) => {
    const result = await files.write(strings(request.workspace_paths), string(request.path), text(request.content), request.full_access === true)
    return { relative_path: result.path, bytes: result.bytes, previous_existed: result.previousExisted, previous_content: result.previousContent }
  }),
  editFile: unary(async (request) => {
    const result = await files.edit(strings(request.workspace_paths), string(request.path), string(request.old_string), text(request.new_string), request.replace_all === true, request.full_access === true)
    return { relative_path: result.path, replacements: result.replacements, bytes: result.bytes, previous_content: result.previousContent }
  }),
  deleteFile: unary(async (request) => {
    const result = await files.delete(strings(request.workspace_paths), string(request.path), request.full_access === true)
    return { relative_path: result.path, existed: result.existed }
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

const shutdown = (): void => server.tryShutdown(() => process.exit(0))
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

function unary(handler: (request: ObjectValue, signal: AbortSignal) => Promise<ObjectValue> | ObjectValue): (call: UnaryCall, callback: Callback) => void {
  return (call, callback) => {
    try {
      access.authorize(call.metadata)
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
  }
}

async function glob(request: ObjectValue, signal: AbortSignal): Promise<ObjectValue> {
  const matcher = wildcard(string(request.pattern))
  const maximum = positive(request.max_results, 1000)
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
  const maximum = positive(request.max_results, 1000)
  const maxBytes = positive(request.max_bytes_per_file, 1048576)
  const matches: ObjectValue[] = []
  let truncated = false
  for await (const file of files.walk(strings(request.workspace_paths), optionalString(request.path) ?? '.', request.include_hidden === true, request.full_access === true)) {
    if (signal.aborted) throw signal.reason
    if (fileMatcher !== null && !fileMatcher.test(file.relativePath)) continue
    const content = await files.read(strings(request.workspace_paths), file.absolutePath, request.full_access === true, maxBytes)
    truncated ||= content.truncated
    if (content.content.includes('\0')) continue
    for (const [index, line] of content.content.split(/\r?\n/u).entries()) {
      expression.lastIndex = 0
      if (!expression.test(line)) continue
      if (matches.length === maximum) {
        truncated = true
        break
      }
      matches.push({ path: file.absolutePath, line: index + 1, text: line })
    }
    if (matches.length === maximum) break
  }
  return { matches, count: matches.length, truncated }
}

interface FileChange {
  readonly relativePath: string
  readonly existedBefore: boolean
  readonly contentBefore: string
  readonly contentAfter: string
}

interface CommandResult extends Awaited<ReturnType<typeof runProcess>> {
  readonly changedFiles: readonly FileChange[]
  readonly changedFilesTruncated: boolean
}

async function command(request: ObjectValue, signal: AbortSignal, git: boolean): Promise<CommandResult> {
  const roots = (await files.validateRoots(strings(request.workspace_paths))).paths
  const fullAccess = request.full_access === true
  const cwd = await files.existing(roots, optionalString(request.cwd) ?? '.', fullAccess)
  const args = strings(request.args)
  if (git) await validateGitPaths(roots, cwd, args, fullAccess)
  const before = await files.snapshotTree(roots, '.', fullAccess, snapshotMaxFiles, snapshotMaxFileBytes)
  const result = await runProcess(
    git ? 'git' : string(request.command),
    args,
    cwd,
    positive(request.timeout_ms, 120000),
    positive(request.output_limit_bytes, 1048576),
    signal,
    git ? {} : stringRecord(request.env)
  )
  const after = await files.snapshotTree(roots, '.', fullAccess, snapshotMaxFiles, snapshotMaxFileBytes)
  return { ...result, changedFiles: diffSnapshots(before.files, after.files), changedFilesTruncated: before.truncated || after.truncated }
}

function diffSnapshots(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): readonly FileChange[] {
  const changes: FileChange[] = []
  for (const [relativePath, content] of before) {
    const afterContent = after.get(relativePath)
    if (afterContent !== content) changes.push({ relativePath, existedBefore: true, contentBefore: content, contentAfter: afterContent ?? '' })
  }
  for (const [relativePath, content] of after) {
    if (!before.has(relativePath)) changes.push({ relativePath, existedBefore: false, contentBefore: '', contentAfter: content })
  }
  return changes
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

function processResponse(result: CommandResult): ObjectValue {
  if (result.startError !== null) throw new Error(result.startError)
  return {
    exit_code: result.exitCode,
    signal: result.signal ?? (result.timedOut ? 'TIMEOUT' : result.cancelled ? 'CANCELLED' : ''),
    stdout: result.stdout,
    stderr: result.stderr,
    duration_ms: Math.round(result.durationMs),
    stdout_truncated: result.stdoutTruncated,
    stderr_truncated: result.stderrTruncated,
    changed_files: result.changedFiles.map((change) => ({ relative_path: change.relativePath, existed_before: change.existedBefore, content_before: change.contentBefore, content_after: change.contentAfter })),
    changed_files_truncated: result.changedFilesTruncated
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
