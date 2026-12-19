import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function openAudit(configPath: string, directory: string) {
  const enabled = { security: true, model: false, rpc: false }
  try {
    const settings: unknown = JSON.parse(await readFile(configPath, 'utf8'))
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Expected an audit configuration object.')
    for (const [key, value] of Object.entries(settings)) {
      if (!Object.hasOwn(enabled, key) || typeof value !== 'boolean') throw new Error('Invalid audit setting.')
      enabled[key as keyof typeof enabled] = value
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let pending = Promise.resolve()
  let failed = false
  function record(category: keyof typeof enabled, event: string, details: Record<string, string | number | undefined>) {
    if (failed || !enabled[category]) return
    const line = JSON.stringify({ time: new Date().toISOString(), category, event, ...details })
    pending = pending.then(async () => {
      if (failed) return
      await mkdir(directory, { recursive: true })
      await appendFile(join(directory, 'executor.jsonl'), line + '\n', { mode: 0o600 })
    }).catch(() => {
      failed = true
      process.stderr.write('Audit storage unavailable. Recording disabled until restart.\n')
    })
  }
  return { record, close: () => pending }
}
