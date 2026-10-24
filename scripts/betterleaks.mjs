import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// Scan current source/configuration bytes, including committable untracked files.
const files = [...new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0'))]
  .filter(path => path && !/^(?:waste|node_modules|dist|\.codegraph)\//u.test(path) && existsSync(path))
const staging = mkdtempSync(join(tmpdir(), 'lens-betterleaks-'))
try {
  for (const file of files) {
    const destination = join(staging, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(file, destination)
  }
  const result = spawnSync('betterleaks', ['dir', staging, '--redact', '--regex-engine', 'stdlib', '--no-banner', '--no-color'], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(staging, { recursive: true, force: true })
}
