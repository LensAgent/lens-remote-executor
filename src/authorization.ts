import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import * as grpc from '@grpc/grpc-js'
import { loopbackPeer } from './access-policy.js'
import { serviceError } from './rpc-errors.js'
import { withPairLock, writePairDocument } from './pair-lock.js'

export const EXECUTOR_PERMISSIONS = ['project.read', 'project.write', 'run.start', 'run.cancel', 'file.read', 'file.write', 'process.execute', 'host.full_access', 'runtime.manage'] as const
const DEFAULT_PERMISSIONS = EXECUTOR_PERMISSIONS.filter(permission => permission !== 'host.full_access')
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

export interface PairRecord {
  readonly client_id: string
  readonly client_kind: 'native' | 'browser'
  readonly mac: string | null
  readonly hardware_id: string | null
  readonly browser_fingerprint: string | null
  readonly isVerified: boolean
  readonly state: 'pending' | 'active' | 'revoked'
  readonly credentialHash: string | null
  readonly request_id: string | null
  readonly request_expires_at: string | null
  readonly auto_approve: boolean
  readonly auth_epoch: number
  readonly policy_revision: number
  readonly permissions: readonly string[]
  readonly project_ids: readonly string[]
  readonly label: string | null
  readonly first_seen_at: string
  readonly last_seen_at: string
}
interface PairDocument { readonly schema_version: 2; readonly revision: number; readonly clients: readonly PairRecord[] }
interface Candidate { readonly peer: string; readonly client: ClaimedClient; readonly credentialHash: string; readonly expiresAt: number; readonly autoApprove: boolean; readonly authEpoch: number }
export interface ClaimedClient { readonly clientId: string; readonly kind: 'native' | 'browser'; readonly mac: string | null; readonly hardwareId: string | null; readonly browserFingerprint: string | null }

export function claimedClient(metadata: grpc.Metadata): ClaimedClient | null {
  const kind = metadataText(metadata, 'x-lens-client-kind')
  const encoded = (value: string): string => Buffer.from(value).toString('base64url')
  if (kind === 'native') {
    const compact = metadataText(metadata, 'x-lens-client-mac').toLowerCase().replaceAll('-', '').replaceAll(':', '')
    if (!/^[a-f0-9]{12}$/u.test(compact)) return null
    const mac = compact.match(/.{2}/gu)?.join(':') ?? ''
    const hardwareId = metadataText(metadata, 'x-lens-hardware-id')
    if (!hardwareId || hardwareId.length > 4096 || mac.length > 256) return null
    return { clientId: `sha256:${digest(`lens-client-id-v1\nkind=native\nmac=${mac}\nhardware_id_b64=${encoded(hardwareId)}`)}`, kind, mac: mac || null, hardwareId, browserFingerprint: null }
  }
  if (kind === 'browser') {
    const fingerprint = metadataText(metadata, 'x-lens-browser-fingerprint')
    if (!fingerprint || fingerprint.length > 4096) return null
    return { clientId: `sha256:${digest(`lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${encoded(fingerprint)}`)}`, kind, mac: null, hardwareId: null, browserFingerprint: fingerprint }
  }
  return null
}
export function metadataText(metadata: grpc.Metadata, name: string): string {
  const value = metadata.get(name)[0]
  return typeof value === 'string' ? value : ''
}

export class ExecutorAccess {
  #records = new Map<string, PairRecord>()
  #candidates = new Map<string, Candidate>()
  #watcher: FSWatcher | undefined
  #poll: NodeJS.Timeout | undefined
  #digest = ''
  #available = false
  #reloadTail: Promise<void> = Promise.resolve()
  onRevoked: (clientId: string, forgetScopes?: boolean) => void = () => undefined

  private constructor(readonly path: string) {}

  static async load(path: string): Promise<ExecutorAccess> {
    if (process.env.EXECUTOR_AUTO_VERIFY === 'true') throw new Error('EXECUTOR_AUTO_VERIFY is no longer supported; approve a confirmed Pair request.')
    const access = new ExecutorAccess(path)
    await withPairLock(path, async () => {
      try { await readFile(path, 'utf8') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await writePairDocument(path, { schema_version: 2, revision: 0, clients: [] }) }
    })
    await access.reload()
    try {
      access.#watcher = watch(await realpath(dirname(path)), (_event, file) => {
        if (file === null || file === basename(path)) void access.reload().catch(() => undefined)
      })
      access.#watcher.unref()
    } catch { /* The reconciliation poll remains the fallback when directory watching is unavailable. */ }
    access.#poll = setInterval(() => { void access.reload().catch(() => undefined) }, 1000)
    access.#poll.unref()
    return access
  }
  close(): void { this.#watcher?.close(); clearInterval(this.#poll) }
  reload(): Promise<void> {
    const operation = this.#reloadTail.then(async () => {
      try {
        const source = await readFile(this.path, 'utf8')
        const hash = digest(source)
        if (hash === this.#digest && this.#available) return
        const next = new Map(parsePairDocument(source).clients.map(entry => [entry.client_id, entry]))
        for (const [id, old] of this.#records) {
          const current = next.get(id)
          if (old.state === 'active' && (current?.state !== 'active' || !current.isVerified || current.credentialHash !== old.credentialHash || current.auth_epoch !== old.auth_epoch || current.policy_revision !== old.policy_revision || JSON.stringify(current.permissions) !== JSON.stringify(old.permissions) || JSON.stringify(current.project_ids) !== JSON.stringify(old.project_ids))) this.onRevoked(id, !current || current.state !== 'active' || current.credentialHash !== old.credentialHash)
        }
        this.#records = next; this.#digest = hash; this.#available = true
      } catch (error) {
        for (const id of this.#records.keys()) this.onRevoked(id)
        this.#records.clear(); this.#available = false; this.#digest = ''
        throw error
      }
    })
    this.#reloadTail = operation.catch(() => undefined)
    return operation
  }
  authenticate(metadata: grpc.Metadata): PairRecord {
    if (!this.#available) throw serviceError('AUTHORIZATION_UNAVAILABLE', grpc.status.UNAVAILABLE)
    const client = claimedClient(metadata)
    const record = client === null ? undefined : this.#records.get(client.clientId)
    if (!record || record.state !== 'active' || !record.isVerified) throw serviceError(record?.state === 'revoked' ? 'CLIENT_REVOKED' : 'CLIENT_UNVERIFIED', grpc.status.UNAUTHENTICATED)
    if (!matches(record.credentialHash, metadataText(metadata, 'x-lens-core-credential'))) throw serviceError('CLIENT_CREDENTIAL_INVALID', grpc.status.UNAUTHENTICATED)
    return record
  }
  current(clientId: string, authEpoch: number): PairRecord {
    const record = this.#records.get(clientId)
    if (!this.#available || !record || record.state !== 'active' || !record.isVerified || record.auth_epoch !== authEpoch) throw serviceError('CLIENT_REVOKED', grpc.status.PERMISSION_DENIED)
    return record
  }
  start(metadata: grpc.Metadata, peer: string): Readonly<Record<string, unknown>> {
    if (!this.#available) throw serviceError('AUTHORIZATION_UNAVAILABLE', grpc.status.UNAVAILABLE)
    const client = claimedClient(metadata)
    if (!client || client.kind !== 'native') throw serviceError('A native Core identity is required.', grpc.status.INVALID_ARGUMENT)
    const record = this.#records.get(client.clientId)
    if (record && !expiredPending(record) && !(record.state === 'pending' && record.credentialHash === null && record.request_id === null && record.request_expires_at === null && !record.auto_approve)) throw serviceError(record.state === 'revoked' ? 'CLIENT_REVOKED' : 'CLIENT_RECOVERY_REQUIRED', grpc.status.FAILED_PRECONDITION)
    for (const [id, candidate] of this.#candidates) if (candidate.expiresAt <= Date.now()) this.#candidates.delete(id)
    const address = peer.replace(/:\d+$/u, '')
    if ([...this.#candidates.values()].filter(candidate => candidate.peer === address).length >= 8) throw serviceError('Too many pairing requests from this peer.', grpc.status.RESOURCE_EXHAUSTED)
    if (this.#candidates.size >= 256) throw serviceError('Pair request capacity reached.', grpc.status.RESOURCE_EXHAUSTED)
    const requestId = randomUUID(), credential = randomBytes(32).toString('base64url'), expiresAt = Date.now() + 300000
    this.#candidates.set(requestId, { peer: address, client, credentialHash: digest(credential), expiresAt, autoApprove: loopbackPeer(peer), authEpoch: record?.auth_epoch ?? 0 })
    return { request_id: requestId, credential, expires_at_ms: expiresAt }
  }
  async confirm(metadata: grpc.Metadata, requestId: string): Promise<Readonly<Record<string, unknown>>> {
    const client = claimedClient(metadata)
    if (!client) throw serviceError('A Core identity is required.', grpc.status.INVALID_ARGUMENT)
    const token = metadataText(metadata, 'x-lens-core-credential')
    if (!this.#available) throw serviceError('AUTHORIZATION_UNAVAILABLE', grpc.status.UNAVAILABLE)
    const existing = this.#records.get(client.clientId)
    const proposed = this.#candidates.get(requestId)
    if (!(existing?.request_id === requestId && matches(existing.credentialHash, token)) &&
        !(proposed?.client.clientId === client.clientId && proposed.expiresAt > Date.now() && matches(proposed.credentialHash, token))) {
      throw serviceError('PAIR_REQUEST_INVALID', grpc.status.UNAUTHENTICATED)
    }
    await withPairLock(this.path, async () => {
      const document = parsePairDocument(await readFile(this.path, 'utf8'))
      const current = document.clients.find(record => record.client_id === client.clientId)
      const resetting = current?.state === 'pending' && current.credentialHash === null && current.request_id === null && current.request_expires_at === null && !current.auto_approve
      if (current && !resetting && !expiredPending(current)) {
        if (current.state === 'revoked') throw serviceError('CLIENT_REVOKED', grpc.status.PERMISSION_DENIED)
        if (current.request_id === requestId && matches(current.credentialHash, token)) return
        throw serviceError('CLIENT_RECOVERY_REQUIRED', grpc.status.FAILED_PRECONDITION)
      }
      const candidate = this.#candidates.get(requestId)
      if (!candidate || candidate.client.clientId !== client.clientId || candidate.expiresAt <= Date.now() || candidate.authEpoch !== (current?.auth_epoch ?? 0) || !matches(candidate.credentialHash, token)) throw serviceError('PAIR_REQUEST_INVALID', grpc.status.UNAUTHENTICATED)
      const clients = document.clients.filter(entry => entry.client_id !== client.clientId && !(expiredPending(entry) && entry.auth_epoch === 0 && entry.policy_revision === 0 && entry.label === null && entry.project_ids.length === 1 && entry.project_ids[0] === '*' && JSON.stringify(entry.permissions) === JSON.stringify(DEFAULT_PERMISSIONS)))
      if (clients.filter(entry => entry.state === 'pending' && entry.request_expires_at !== null && !expiredPending(entry)).length >= 64 || clients.length >= 4096) throw serviceError('Pair client capacity reached.', grpc.status.RESOURCE_EXHAUSTED)
      const timestamp = new Date().toISOString()
      const record: PairRecord = { client_id: client.clientId, client_kind: client.kind, mac: client.mac, hardware_id: client.hardwareId, browser_fingerprint: client.browserFingerprint,
        state: 'pending', isVerified: false, credentialHash: candidate.credentialHash, request_id: requestId, request_expires_at: new Date(candidate.expiresAt).toISOString(), auto_approve: candidate.autoApprove,
        auth_epoch: current?.auth_epoch ?? 0, policy_revision: current?.policy_revision ?? 0, permissions: current?.permissions ?? [...DEFAULT_PERMISSIONS], project_ids: current?.project_ids ?? ['*'], label: current?.label ?? null, first_seen_at: current?.first_seen_at ?? timestamp, last_seen_at: timestamp }
      await writePairDocument(this.path, { schema_version: 2, revision: document.revision + 1, clients: [...clients, record] })
      this.#candidates.delete(requestId)
    })
    await this.reload()
    return this.status(metadata)
  }
  status(metadata: grpc.Metadata): Readonly<Record<string, unknown>> {
    if (!this.#available) throw serviceError('AUTHORIZATION_UNAVAILABLE', grpc.status.UNAVAILABLE)
    const client = claimedClient(metadata)
    if (!client) throw serviceError('A Core identity is required.', grpc.status.INVALID_ARGUMENT)
    const record = this.#records.get(client.clientId)
    if (!record) return { client_id: client.clientId, status: 'unknown', auth_epoch: 0, policy_revision: 0 }
    if (expiredPending(record) || (record.state === 'pending' && record.credentialHash === null && record.request_id === null && record.request_expires_at === null && !record.auto_approve)) return { client_id: client.clientId, status: 'reset', auth_epoch: record.auth_epoch, policy_revision: record.policy_revision }
    if (!matches(record.credentialHash, metadataText(metadata, 'x-lens-core-credential'))) return { client_id: client.clientId, status: record.state === 'revoked' ? 'revoked' : 'recovery_required', auth_epoch: record.auth_epoch, policy_revision: record.policy_revision }
    return { client_id: client.clientId, status: record.state, auth_epoch: record.auth_epoch, policy_revision: record.policy_revision }
  }
}

function matches(hash: string | null, token: string): boolean {
  return hash !== null && tokenPattern.test(token) && timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(digest(token), 'hex'))
}
function parsePairDocument(source: string): PairDocument {
  const value: unknown = JSON.parse(source)
  if (!value || typeof value !== 'object' || !('clients' in value) || !Array.isArray(value.clients)) throw new Error('Invalid pairing document.')
  const doc = value as Record<string, unknown>, legacy = doc.schema_version === undefined
  if (!legacy && (doc.schema_version !== 2 || !Number.isSafeInteger(doc.revision) || Number(doc.revision) < 0)) throw new Error('Invalid pairing revision.')
  const seen = new Set<string>()
  const clients = value.clients.map((raw: unknown): PairRecord => {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid pairing record.')
    const entry = raw as Record<string, unknown>
    if (typeof entry.client_id !== 'string' || seen.has(entry.client_id) || !['native', 'browser'].includes(String(entry.client_kind))) throw new Error('Invalid pairing identity.')
    seen.add(entry.client_id)
    const state = legacy ? entry.isVerified === true ? 'active' : 'revoked' : entry.state
    const hash = entry.credentialHash ?? null
    if (!['pending', 'active', 'revoked'].includes(String(state)) || (hash !== null && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)))) throw new Error('Invalid pairing credential.')
    if (!legacy && ((state === 'active') !== (entry.isVerified === true))) throw new Error('Inconsistent pairing state.')
    const permissions = entry.permissions ?? (legacy ? [...DEFAULT_PERMISSIONS] : [])
    const projectIds = entry.project_ids ?? (legacy ? ['*'] : [])
    if (!Array.isArray(permissions) || permissions.some(item => typeof item !== 'string') || !Array.isArray(projectIds) || projectIds.some(item => typeof item !== 'string')) throw new Error('Invalid pairing permissions.')
    const epoch = entry.auth_epoch ?? 0, revision = entry.policy_revision ?? 0
    if (!Number.isSafeInteger(epoch) || Number(epoch) < 0 || !Number.isSafeInteger(revision) || Number(revision) < 0) throw new Error('Invalid pairing version.')
    const nullable = (field: string): string | null => typeof entry[field] === 'string' ? entry[field] : null
    return { client_id: entry.client_id, client_kind: entry.client_kind as 'native' | 'browser', state: state as PairRecord['state'], isVerified: entry.isVerified === true,
      credentialHash: hash, request_id: nullable('request_id'), request_expires_at: nullable('request_expires_at'), auto_approve: !legacy && entry.auto_approve === true,
      auth_epoch: Number(epoch), policy_revision: Number(revision), permissions, project_ids: projectIds, mac: nullable('mac'), hardware_id: nullable('hardware_id'), browser_fingerprint: nullable('browser_fingerprint'),
      label: nullable('label'), first_seen_at: nullable('first_seen_at') ?? new Date().toISOString(), last_seen_at: nullable('last_seen_at') ?? new Date().toISOString() }
  })
  return { schema_version: 2, revision: Number(doc.revision ?? 0), clients }
}

function expiredPending(record: PairRecord): boolean {
  return record.state === 'pending' && record.request_expires_at !== null && Date.parse(record.request_expires_at) <= Date.now()
}
