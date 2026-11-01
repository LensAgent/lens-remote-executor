import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { WorkspaceFiles } from '../filesystem.js'
import { RequestError } from '../request-error.js'
import { processEnvironment, runProcess, type ProcessResult } from './process.js'

export async function createWorktree(files: WorkspaceFiles, paths: readonly string[], targetName: string, branch: string,
  signal: AbortSignal, authorize: () => void): Promise<{ readonly path: string; readonly branch: string; readonly commit: string }> {
  if (paths.length !== 2) throw new RequestError('A source and destination Workspace root are required.')
  if (!targetName || targetName === '.' || targetName === '..' || Array.from(targetName).some(char => char === '/' || char === '\\' || char.charCodeAt(0) < 32)
    || (process.platform === 'win32' && (/[<>:"|?*]/u.test(targetName) || /[. ]$/u.test(targetName)))) {
    throw new RequestError('The Worktree name must be one directory name.')
  }
  if (!branch || branch.startsWith('-') || branch.includes('@{')) throw new RequestError('The branch name is invalid.')
  const roots = (await files.validateRoots(paths)).paths
  const source = roots[0], destination = roots[1]
  if (source === undefined || destination === undefined) throw new RequestError('A source and destination Workspace root are required.')
  const marker = await lstat(join(source, '.git')).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw error
  })
  if (marker === null || (!marker.isDirectory() && !marker.isFile())) throw new RequestError('The source Workspace root is not a Git worktree.')
  const target = await files.target([destination], targetName)
  try { await lstat(target); throw new RequestError('The destination already exists.', 'conflict') }
  catch (error) {
    if (error instanceof RequestError) throw error
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
  const git = await findGit(signal)
  const run = async (cwd: string, args: readonly string[]): Promise<ProcessResult> => {
    signal.throwIfAborted()
    authorize()
    return runProcess(git, ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
      '-c', 'core.fsmonitor=false', '-C', cwd, ...args], cwd, 120000, 65536, signal)
  }
  const check = await run(source, ['check-ref-format', '--branch', branch])
  if (check.exitCode !== 0 || check.startError !== null || check.stdout.replace(/\r?\n$/u, '') !== branch) throw new RequestError('The branch name is invalid.')
  const current = await run(source, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const commit = current.stdout.trim()
  if (current.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) throw new RequestError('The source Git worktree has no usable HEAD.', 'failed_precondition')
  const existingBranch = await run(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  if (existingBranch.exitCode === 0) throw new RequestError('The branch already exists.', 'conflict')
  if (existingBranch.exitCode !== 1 || existingBranch.startError !== null) throw new RequestError('The Git branch could not be checked.', 'failed_precondition')
  signal.throwIfAborted()
  authorize()
  const created = await run(source, ['worktree', 'add', '-b', branch, '--', target, commit])
  if (created.exitCode !== 0 || created.timedOut || created.cancelled || created.startError !== null) {
    throw new RequestError('Git did not confirm Worktree creation; inspect the target and branch before retrying.', 'failed_precondition')
  }
  const actual = await files.existing([destination], target, false)
  const checkedBranch = await run(actual, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const checkedCommit = await run(actual, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (checkedBranch.exitCode !== 0 || checkedCommit.exitCode !== 0 || checkedBranch.stdout.replace(/\r?\n$/u, '') !== branch || checkedCommit.stdout.trim() !== commit) {
    throw new RequestError('Git created a Worktree but its state could not be verified.', 'failed_precondition')
  }
  return { path: actual, branch, commit }
}

async function findGit(signal: AbortSignal): Promise<string> {
  const path = Object.entries(processEnvironment()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
  for (const directory of path.split(delimiter).map(value => value.trim().replace(/^"(.*)"$/u, '$1')).filter(isAbsolute).slice(0, 256)) {
    signal.throwIfAborted()
    const candidate = join(directory, process.platform === 'win32' ? 'git.exe' : 'git')
    try {
      if (!(await stat(candidate)).isFile()) continue
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') throw error
    }
  }
  throw new RequestError('Git was not found in the Executor PATH.', 'not_found')
}
