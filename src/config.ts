import { mkdir, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathsOverlap } from './business-policy.js'
import { envBoolean, isLoopbackHost } from './rpc-validators.js'
import type { ProtectedResource } from './path-utils.js'

export interface ExecutorConfig {
  readonly protoPath: string
  readonly host: string
  readonly listenHost: string
  readonly address: string
  readonly allowedParent: string
  readonly stateDir: string
  readonly stateDirExplicit: boolean
  readonly pairPath: string
  readonly auditConfigPath: string
  readonly auditDir: string
  readonly businessMode: boolean
  readonly localFolderConsent: boolean
  readonly tlsEnabled: boolean
  readonly tlsCertFile: string | undefined
  readonly tlsKeyFile: string | undefined
  readonly tlsCaFile: string | undefined
  readonly shellConfigPath: string | undefined
  readonly directoryPolicyPath: string | undefined
  readonly protectedResources: readonly ProtectedResource[]
}

const defaultProtoPath = resolve(dirname(fileURLToPath(import.meta.url)), '../proto/executor.proto')

export async function loadExecutorConfig(env: NodeJS.ProcessEnv = process.env): Promise<ExecutorConfig> {
  if (env.EXECUTOR_AUTO_VERIFY === 'true') {
    throw new Error('EXECUTOR_AUTO_VERIFY is no longer supported; approve a confirmed Pair request.')
  }
  const host = env.EXECUTOR_HOST ?? '127.0.0.1'
  const listenHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const address = `${listenHost.includes(':') ? `[${listenHost}]` : listenHost}:${env.EXECUTOR_PORT ?? '50051'}`
  const allowedParent = resolve(env.EXECUTOR_ALLOWED_PARENT_DIR ?? process.cwd())
  const businessMode = envBoolean('EXECUTOR_BUSINESS_MODE', env)
  const localFolderConsent = envBoolean('EXECUTOR_LOCAL_FOLDER_CONSENT', env)
  const tlsEnabled = envBoolean('EXECUTOR_TLS_ENABLED', env)
  const directoryPolicyPath = env.EXECUTOR_DIRECTORY_POLICY_PATH
  const shellConfigPath = env.EXECUTOR_SHELL_CONFIG_PATH
  const stateDirExplicit = env.EXECUTOR_STATE_DIR !== undefined
  const stateDir = resolve(env.EXECUTOR_STATE_DIR ?? 'executor-state')
  const pairPath = resolve(env.EXECUTOR_PAIR_PATH ?? 'config/pair.json')
  const auditConfigPath = env.LENS_AUDIT_CONFIG ?? 'config/audit.json'
  const auditDir = resolve(env.EXECUTOR_AUDIT_DIR ?? 'audit')
  const protoPath = env.EXECUTOR_PROTO_PATH === undefined ? defaultProtoPath : resolve(env.EXECUTOR_PROTO_PATH)

  if (localFolderConsent && (!isLoopbackHost(listenHost) || businessMode || directoryPolicyPath !== undefined)) {
    throw new Error('Local folder consent requires a loopback-only, verified desktop Executor without business mode or directory policy.')
  }
  if (!isLoopbackHost(host) && !tlsEnabled) {
    throw new Error('TLS is required when the Executor listens outside loopback.')
  }
  if (businessMode || directoryPolicyPath !== undefined) {
    const parent = await realpath(allowedParent)
    const isolatedDirs = [stateDir, dirname(pairPath), ...(directoryPolicyPath === undefined ? [] : [dirname(resolve(directoryPolicyPath))])]
    for (const directory of isolatedDirs) {
      await mkdir(directory, { recursive: true })
      if (pathsOverlap(parent, await realpath(directory))) {
        throw new Error('Business mode requires history and pairing directories outside the shared-file parent.')
      }
    }
  }

  const protectedResources: ProtectedResource[] = [
    { path: pairPath, kind: 'file' },
    ...['', '-journal', '-wal', '-shm'].map(suffix => ({ path: `${pairPath}.lock.sqlite${suffix}`, kind: 'file' as const })),
    { path: `${pairPath}.lock`, kind: 'directory' },
    { path: `${pairPath}.lock.reaper`, kind: 'directory' },
    { path: `${pairPath}.staging`, kind: 'directory' },
    { path: stateDir, kind: 'directory' },
    { path: auditDir, kind: 'directory' },
    ...[auditConfigPath, directoryPolicyPath, shellConfigPath, env.EXECUTOR_TLS_KEY_FILE, env.EXECUTOR_TLS_CERT_FILE, env.EXECUTOR_TLS_CA_FILE]
      .filter((path): path is string => path !== undefined)
      .map(path => ({ path: resolve(path), kind: 'file' as const }))
  ]

  return {
    protoPath,
    host,
    listenHost,
    address,
    allowedParent,
    stateDir,
    stateDirExplicit,
    pairPath,
    auditConfigPath,
    auditDir,
    businessMode,
    localFolderConsent,
    tlsEnabled,
    tlsCertFile: env.EXECUTOR_TLS_CERT_FILE,
    tlsKeyFile: env.EXECUTOR_TLS_KEY_FILE,
    tlsCaFile: env.EXECUTOR_TLS_CA_FILE,
    shellConfigPath,
    directoryPolicyPath,
    protectedResources
  }
}
