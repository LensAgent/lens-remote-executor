import { lstat, unlink } from 'node:fs/promises'
import { fileError } from './file-edits.js'
import { applyHunks, parsePatch } from './file-patch.js'
import { readEditableFile, writeAtomic, type WorkspaceFiles } from './filesystem.js'
import type { FileHistory, PendingChange, ReplyValue } from './history.js'
import { RequestError } from './request-error.js'

export async function executePatch(files: WorkspaceFiles, history: FileHistory, roots: readonly string[], full: boolean,
  workspace: string, call: string, digest: string, patch: string, authorize: () => void): Promise<ReplyValue> {
  const canonical = (path: string) => files.canonical(roots, path, full)
  return history.once(workspace, call, digest, async () => {
    const replay = await history.replay(workspace, call, digest, canonical)
    if (replay) return replay
    const sections = parsePatch(patch)
    const targets = new Map<string, string>()
    for (const section of sections) {
      for (const path of [section.path, section.moveTo].filter(Boolean)) {
        authorize()
        if (targets.has(path)) fileError('PATCH_OVERLAP', path, 'Each path may occur in only one file section.')
        const target = await canonical(path)
        if ((section.operation === 'delete' || section.operation === 'move') && (await lstat(await files.target(roots, path, full)).catch(missing))?.isSymbolicLink()) {
          fileError('PATCH_INVALID', path, 'Cannot delete or move a symbolic link.')
        }
        targets.set(path, target)
      }
    }
    return history.serializeBatch([...targets.values()], async () => {
      const changes: PendingChange[] = []
      const receipts = []
      let total = 0
      for (const section of sections) {
        authorize()
        const { path, operation, moveTo, hunks } = section
        const source = targets.get(path) as string
        const target = targets.get(moveTo || path) as string
        if (operation === 'add' || moveTo) {
          if (await lstat(target).catch(missing)) fileError('FILE_ALREADY_EXISTS', moveTo || path, 'Patch destination already exists.')
        }
        const previous = operation === 'add' ? null : await readEditableFile(source, path)
        const before = previous?.bytes ?? null
        const after = operation === 'delete' ? null : Buffer.from(previous ? applyHunks(section, previous.text) : section.content)
        total += (before?.length ?? 0) + (after?.length ?? 0)
        if (total > 64 * 1024 * 1024) fileError('FILE_TOO_LARGE', path, 'Patch preimages and postimages exceed 64 MiB.')
        const changed = moveTo !== '' || !before || !after || !before.equals(after)
        receipts.push({ path, operation, move_to: moveTo, changed, units_applied: hunks.length || 1,
          bytes_written: changed && after ? after.byteLength : 0 })
        if (moveTo) {
          changes.push({ absolutePath: target, rootPath: await files.root(roots, target, full), before: null, after })
        }
        changes.push({ absolutePath: source, rootPath: await files.root(roots, source, full), before, after: moveTo ? null : after })
      }
      const reply = { changed: receipts.some(entry => entry.changed), files: receipts }
      authorize()
      const record = await history.prepare(workspace, call, changes, { digest, reply })
      const applied: PendingChange[] = []
      try {
        for (const change of changes) {
          if (change.before && change.after && change.before.equals(change.after)) continue
          await publish(change.absolutePath, change.before, change.after, canonical, authorize)
          applied.push(change)
        }
      } catch (error) {
        // Roll back only our own postimages. A conflicting external change leaves
        // the record PREPARED so history can reconcile it instead of guessing.
        let incomplete = false
        for (const change of applied.reverse()) {
          try { await publish(change.absolutePath, change.after, change.before, canonical, authorize) }
          catch { incomplete = true }
        }
        if (incomplete) throw new RequestError('Partial patch. Inspect Call history before retrying.', 'failed_precondition')
        await history.markAborted(record)
        throw error
      }
      await history.markCommitted(record)
      return reply
    })
  })
}

function missing(error: unknown): undefined {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
  throw error
}

async function publish(path: string, before: Buffer | null, after: Buffer | null,
  canonical: (path: string) => Promise<string>, authorize: () => void): Promise<void> {
  authorize()
  if (await canonical(path) !== path || (before && !(await readEditableFile(path, path)).bytes.equals(before))) {
    throw new RequestError('Patch target changed after planning.', 'conflict')
  }
  authorize()
  if (after === null) await unlink(path)
  else await writeAtomic(path, after, before === null, authorize)
}
