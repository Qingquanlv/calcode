import { spawnSync } from 'node:child_process'

// Git diagnostics can include private paths. Keep both streams out of the log.
function readGit(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.error || (result.status !== 0 && !(args[0] === 'grep' && result.status === 1))) {
    console.error('Could not inspect the Git index. Check the repository and Git installation.')
    process.exit(1)
  }
  return result.stdout
}

// Use the same expressions for Git's extended regex and local filename checks.
const pattern = [
  '/(Users|home)/[A-Za-z0-9_.-]+/', '/private/var/folders/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/',
  'ses_[A-Za-z0-9]{26}', 'sk-[A-Za-z0-9_-]{20,}', 'gh[pousr]_[A-Za-z0-9]{26,}',
  'github_pat_[A-Za-z0-9_]{28,}', 'glpat-[A-Za-z0-9_-]{18,}', '(AKIA|ASIA)[A-Z0-9]{16}',
  'npm_[A-Za-z0-9]{36,}',
  '-----BEGIN (OPENSSH |RSA |EC |ENCRYPTED )?PRIVATE KEY-----'
].join('|')
const sensitive = new RegExp(pattern)
const credentials = /(^|\/)(?:\.npmrc|\.netrc|\.git-credentials|\.codex\/(?:auth\.json|config\.toml)|\.aws\/credentials|\.claude\/\.credentials\.json|opencode\/auth\.json)$/i
const localData = /(^|\/)(?:\.env(?:\..+)?|\.local-secret\.key|\.vitest-secret-token|\.synthetic-home|\.worktrees|.*\.(?:sqlite3?|db3?)(?:-wal|-shm|-journal)?|.*\.(?:p12|p8|pfx|dmp|keystore|ndjson|key|pem|mobileprovision|log(?:\.\d+)?(?:\.gz)?|jsonl(?:\.zstd)?))(?:$|\/)/i
const files = readGit(['ls-files', '-z']).split('\0').filter(Boolean)
const positions = new Map(files.map((name, index) => [name, index + 1]))
const findings = new Set()
for (const [name, position] of positions) {
  const path = name.replace(/(^|\/)\.env\.example$/, '')
  if (localData.test(path) || credentials.test(name) || sensitive.test('/' + name)) {
    findings.add(`file #${position}`)
  }
}

const hits = readGit(['grep', '--cached', '--no-color', '-I', '-n', '-o', '-z', '-E', '-e', pattern])
for (const hit of hits.split(/\r?\n/)) {
  if (!hit) continue
  const [file, line, match] = hit.split('\0')
  if (!positions.has(file) || !/^\d+$/.test(line) || !match) {
    console.error('Could not locate a match in the Git index.')
    process.exit(1)
  }
  if (file.startsWith('tests/') && /^\/Users\/dev\/$/.test(match)) continue
  findings.add(`file #${positions.get(file)}:${line}`)
}

if (findings.size) {
  console.error('Review possible private data. Numbers refer to git ls-files -z order (starting at 1) and optional line numbers.')
  for (const position of findings) console.error(position)
  process.exitCode = 1
} else {
  console.log(`Checked ${files.length} indexed files. Git history and binary contents require separate review.`)
}
