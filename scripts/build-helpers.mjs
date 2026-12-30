import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export function runHelperBuild(platform = process.platform, rootDir = join(import.meta.dirname, '..')) {
  if (platform !== 'darwin') {
    console.log(`[calcode] Skipping macOS Swift helper build on platform: ${platform}`)
    return { skipped: true, status: 0 }
  }
  const scriptPath = join(rootDir, 'scripts', 'build-calendar-helper.sh')
  const result = spawnSync('bash', [scriptPath], {
    cwd: rootDir,
    stdio: 'inherit'
  })
  if (result.error) {
    throw result.error
  }
  return { skipped: false, status: result.status ?? 1 }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].endsWith('build-helpers.mjs')

if (isDirectEntry) {
  const { status } = runHelperBuild()
  if (status !== 0) {
    process.exit(status)
  }
}
