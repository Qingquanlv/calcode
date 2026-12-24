import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const PUBLIC_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'ROADMAP.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'THIRD_PARTY_NOTICES.md',
  'TRADEMARK.md',
  'AGENTS.md'
] as const

const README_ASSETS = [
  '.github/assets/workspace-tasks-after.png',
  '.github/assets/gantt-folded-after.png',
  '.github/assets/calendar-range-en.png',
  '.github/assets/calendar-range-zh-CN.png'
] as const

describe('open-source documentation hygiene', () => {
  it('ships required root governance, changelog, and roadmap files', () => {
    for (const rel of ['LICENSE', ...PUBLIC_DOCS]) {
      const fullPath = resolve(root, rel)
      expect(existsSync(fullPath), `${rel} should exist`).toBe(true)
      expect(readFileSync(fullPath, 'utf8').trim().length, `${rel} should be non-empty`).toBeGreaterThan(0)
    }

    const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8')
    expect(changelog).toContain('## [1.0.0]')
    expect(changelog).toContain('更新日志')

    const roadmap = readFileSync(resolve(root, 'ROADMAP.md'), 'utf8')
    expect(roadmap).toContain('DMG')
    expect(roadmap).toContain('ACP')
    expect(roadmap).toContain('发展路线图')
  })

  it('stores README screenshots in .github/assets, ignores docs/, and tracks no files under docs/', () => {
    for (const rel of README_ASSETS) {
      expect(existsSync(resolve(root, rel)), `${rel} should exist`).toBe(true)
    }

    const readmeEn = readFileSync(resolve(root, 'README.md'), 'utf8')
    const readmeZh = readFileSync(resolve(root, 'README.zh-CN.md'), 'utf8')
    expect(readmeEn).toContain('.github/assets/workspace-tasks-after.png')
    expect(readmeZh).toContain('.github/assets/workspace-tasks-after.png')
    expect(readmeEn).toContain('[Changelog](CHANGELOG.md)')
    expect(readmeEn).toContain('[Roadmap](ROADMAP.md)')
    expect(readmeZh).toContain('[更新日志](CHANGELOG.md)')
    expect(readmeZh).toContain('[路线图](ROADMAP.md)')

    const gitignore = readFileSync(resolve(root, '.gitignore'), 'utf8')
    expect(gitignore.split(/\r?\n/)).toContain('docs/')

    const trackedDocs = execFileSync('git', ['ls-files', 'docs/'], { cwd: root, encoding: 'utf8' }).trim()
    expect(trackedDocs).toBe('')
  })

  it('has zero broken local relative markdown links across public documentation', () => {
    const broken: Array<{ file: string; link: string }> = []
    const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g

    for (const rel of PUBLIC_DOCS) {
      const fullPath = resolve(root, rel)
      const content = readFileSync(fullPath, 'utf8')
      const baseDir = dirname(fullPath)
      let match: RegExpExecArray | null
      while ((match = linkPattern.exec(content)) !== null) {
        const raw = match[1].trim().split(/\s+/)[0]
        if (/^(https?:|mailto:|#|file:)/.test(raw)) continue
        const [target] = raw.split('#')
        if (!target) continue
        if (!existsSync(resolve(baseDir, target))) {
          broken.push({ file: rel, link: raw })
        }
      }
    }

    expect(broken).toEqual([])
  })
})
