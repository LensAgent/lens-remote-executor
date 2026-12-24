#!/usr/bin/env node
// A detached Executor outlives the program that started it and must not depend on that program's
// stdio pipes. Once the read end of an inherited stdout pipe closes, the next write raises EPIPE
// asynchronously as a stream `error` event -- stdout is a startup courtesy, not a dependency.
process.stdout.on('error', () => undefined)

import { startExecutorServer } from './server.js'

await startExecutorServer()
