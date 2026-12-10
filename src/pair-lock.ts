import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const writers = new Map<string, Promise<void>>()

/** Shared with Core and Launcher: the lock covers the complete read/check/replace transaction. */
export async function withPairLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = writers.get(path) ?? Promise.resolve()
  const result = previous.then(() => transact(path, operation))
  const tail = result.then(() => {}, () => {})
  writers.set(path, tail)
  try { return await result } finally { if (writers.get(path) === tail) writers.delete(path) }
}

async function transact<T>(path: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true })
  const lock = new DatabaseSync(`${path}.lock.sqlite`)
  const deadline = performance.now() + 5000
  try {
    for (;;) {
      try { lock.exec('BEGIN EXCLUSIVE'); break } catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error
        if (performance.now() >= deadline) throw new Error('Pairing storage is busy.')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    return await operation()
  } finally { lock.close() }
}

export async function writePairDocument(path: string, document: unknown): Promise<void> {
  const staging = `${path}.staging`
  await mkdir(staging, { recursive: true, mode: 0o700 })
  const temporary = join(staging, `${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flush: true })
    const deadline = performance.now() + 500
    for (;;) {
      try { await rename(temporary, path); break } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || performance.now() >= deadline) throw error
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
  } finally { await rm(temporary, { force: true }) }
}
