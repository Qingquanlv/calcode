import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = join(import.meta.dirname, '../scripts/check-public-files.mjs')

describe('public snapshot check', () => {
  let cwd: string
  const options = () => ({
    cwd, env: { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' as const
  })
  const git = (...args: string[]) => execFileSync('git', args, { ...options(), stdio: 'pipe' })
  const check = () => spawnSync(process.execPath, [script], options())
  const write = (file: string, text = '') => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), text)
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'calcode-index-'))
    git('init', '-q')
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  it('rejects private config paths and token-shaped filenames without logging them', () => {
    const files = [
      '.npmrc', '.netrc', '.git-credentials', '.codex/auth.json', '.codex/config.toml', '.aws/credentials',
      '.claude/.credentials.json', 'opencode/auth.json', 'secret.log.2.gz', 'npm_' + 'a'.repeat(36) + '.txt'
    ]
    for (const file of files) write('private/' + file)
    git('add', '-f', '.')
    const result = check()
    expect(result.status).toBe(1)
    const output = result.stdout + result.stderr
    expect(output.match(/file #\d+/g)).toHaveLength(files.length)
    expect(output).not.toContain('private/')
    for (const name of files) expect(output).not.toContain(name)
  })

  it('reports only index positions and line numbers, including when a staged credential was edited out', () => {
    const tokens = ['npm_' + 'a'.repeat(36), 'ASIA' + 'K'.repeat(16), 'ghp_' + 'b'.repeat(36)]
    write('example.txt', ['safe', ...tokens].join('\n'))
    git('add', '.')
    write('example.txt', 'safe')
    const result = check()
    expect(result.status).toBe(1)
    const output = result.stdout + result.stderr
    for (const line of [2, 3, 4]) expect(output).toContain(`file #1:${line}`)
    expect(output).not.toContain('example.txt')
    for (const token of tokens) expect(output).not.toContain(token)
  })

  it('allows placeholders and ignores untracked files', () => {
    write('.env.example', 'API_KEY=\n')
    write('example.txt', 'npm_config_registry ASIA short example')
    git('add', '.')
    write('.netrc')
    expect(check().status).toBe(0)
  })
})
