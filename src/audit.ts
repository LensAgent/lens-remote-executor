import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMissing } from './path-utils.js'

export interface AuditSink {
  record(category: 'security' | 'model' | 'rpc', event: string, details: Record<string, string | number | undefined>): void
  close(): Promise<void>
}

export async function openAudit(configPath: string, directory: string): Promise<AuditSink> {
  const enabled = { security: true, model: false, rpc: false }
  try {
    const settings: unknown = JSON.parse(await readFile(configPath, 'utf8'))
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Expected an audit configuration object.')
    for (const [key, value] of Object.entries(settings)) {
      if (!Object.hasOwn(enabled, key) || typeof value !== 'boolean') throw new Error('Invalid audit setting.')
      enabled[key as keyof typeof enabled] = value
    }
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  const filePath = join(directory, 'executor.jsonl')
  let dirReady = false
  let pending = Promise.resolve()
  let queued = 0
  let degraded = false
  const maxQueued = 4096

  function record(category: keyof typeof enabled, event: string, details: Record<string, string | number | undefined>): void {
    if (!enabled[category] || queued >= maxQueued) return
    const line = JSON.stringify({ time: new Date().toISOString(), category, event, ...details })
    queued++
    pending = pending.then(async () => {
      try {
        if (!dirReady) {
          await mkdir(directory, { recursive: true, mode: 0o700 })
          dirReady = true
        }
        await appendFile(filePath, line + '\n', { mode: 0o600 })
        degraded = false
      } catch (error) {
        dirReady = false
        if (!degraded) {
          degraded = true
          process.stderr.write(`Audit storage write failed: ${error instanceof Error ? error.message : String(error)}\n`)
        }
      } finally {
        queued--
      }
    })
  }
  return { record, close: () => pending }
}
