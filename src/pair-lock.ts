import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Shared with Core and Launcher: the lock covers the complete read/check/replace transaction. */
export async function withPairLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  await mkdir(dirname(path), { recursive: true })
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      await mkdir(lock)
      await writeFile(`${lock}/owner.json`, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let ownsReaper = false
      try {
        const observed = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8')) as { pid?: unknown }
        if (typeof observed.pid === 'number' && Number.isSafeInteger(observed.pid) && observed.pid > 0) {
          try { process.kill(observed.pid, 0) }
          catch (failure) {
            if ((failure as NodeJS.ErrnoException).code === 'ESRCH') {
              // Serialize recovery separately: a second stale observer must never delete a new
              // writer's lock after the first recovery has finished.
              await mkdir(`${lock}.reaper`)
              ownsReaper = true
              const current = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8')) as { pid?: unknown }
              if (typeof current.pid === 'number' && Number.isSafeInteger(current.pid) && current.pid > 0) {
                try { process.kill(current.pid, 0) }
                catch (currentFailure) {
                  if ((currentFailure as NodeJS.ErrnoException).code === 'ESRCH') {
                    await rm(lock, { recursive: true, force: true })
                    continue
                  }
                }
              }
            }
          }
        }
      } catch { /* A live writer may still be publishing its owner file, or another reaper owns recovery. */ }
      finally { if (ownsReaper) await rm(`${lock}.reaper`, { recursive: true, force: true }) }
      if (Date.now() >= deadline) throw new Error('Pairing storage is busy.')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  try { return await operation() } finally { await rm(lock, { recursive: true, force: true }) }
}

export async function writePairDocument(path: string, document: unknown): Promise<void> {
  const staging = `${path}.staging`
  await mkdir(staging, { recursive: true, mode: 0o700 })
  const temporary = join(staging, `${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}
