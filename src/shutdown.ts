import type { Server } from '@grpc/grpc-js'

/** Stop accepting RPCs, then cancel command processes after a bounded grace.
 * File/history mutations drain naturally; a timeout is reported, never treated
 * as proof that arbitrary side effects can safely be interrupted or replayed. */
export async function drainServer(server: Pick<Server, 'tryShutdown'>, commands: ReadonlySet<AbortController>, onTimeout: () => void, graceMs = 30_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        for (const command of commands) command.abort(new Error('Executor shutdown grace expired.'))
        onTimeout()
      }, graceMs)
      server.tryShutdown(error => error === undefined ? resolve() : reject(error))
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
