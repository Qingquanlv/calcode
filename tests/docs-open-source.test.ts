import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { getLanguagePreference, setLanguagePreference, t } from '@shared/i18n'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const READMES = [
  ['en', 'README.md'],
  ['zh-CN', 'README.zh-CN.md']
] as const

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
    expect(readmeEn).toContain('https://github.com/Qingquanlv/calcode/releases')
    expect(readmeEn).toContain('xattr -cr /Applications/CalCode.app')
    expect(readmeZh).toContain('[更新日志](CHANGELOG.md)')
    expect(readmeZh).toContain('[路线图](ROADMAP.md)')
    expect(readmeZh).toContain('https://github.com/Qingquanlv/calcode/releases')
    expect(readmeZh).toContain('xattr -cr /Applications/CalCode.app')

    const gitignore = readFileSync(resolve(root, '.gitignore'), 'utf8')
    expect(gitignore.split(/\r?\n/)).toContain('docs/')

    const trackedDocs = execFileSync('git', ['ls-files', 'docs/'], { cwd: root, encoding: 'utf8' }).trim()
    expect(trackedDocs).toBe('')
  })

  it.each(READMES)('embeds the matching %s demo before the first README section', (locale, file) => {
    const ids = {
      en: '36aeac77-fd25-4c17-b67f-a7ecf4159f71',
      'zh-CN': '33778ec5-f170-40aa-a3dc-cf70dea3e119'
    }
    const intro = readFileSync(resolve(root, file), 'utf8').split(/^## /m, 1)[0]
    // GitHub recognizes an attachment URL in its own paragraph as a native video player.
    const demos = intro.split(/\r?\n\r?\n/).filter(block => block.includes('github.com/user-attachments/'))
    expect(demos).toEqual(['https://github.com/user-attachments/assets/' + ids[locale]])
    expect(intro).not.toContain('.mp4?raw=true')
  })

  it.each(READMES)('documents the current tour and separate scheduling controls in %s', (locale, file) => {
    const readme = readFileSync(resolve(root, file), 'utf8')
    for (const screen of ['link', 'review']) {
      expect(readme).toContain(`](.github/assets/${screen}-${locale}.png)`)
    }
    const previous = getLanguagePreference()
    try {
      setLanguagePreference(locale)
      const tour = ['填入示例', '查看甘特图', '查看执行看板', '去配置'] as const
      let position = -1
      for (const key of tour) {
        const next = readme.indexOf(t(key), position + 1)
        expect(next, `${file} should cover "${t(key)}" in tour order`).toBeGreaterThan(position)
        position = next
      }
      for (const key of ['重新查看新手引导', '自动在日历上创建日程', '到点自动创建智能体会话', '允许提前开始'] as const) {
        expect(readme).toContain(t(key))
      }
      expect(readme).not.toMatch(/仅观察|observe mode/i)
    } finally {
      setLanguagePreference(previous)
    }
  })

  it('has zero broken local relative markdown links across public documentation', () => {
    const broken: Array<{ file: string; link: string }> = []
    const ignoredDocs = resolve(root, 'docs')
    const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g

    for (const rel of PUBLIC_DOCS) {
      const fullPath = resolve(root, rel)
      const content = readFileSync(fullPath, 'utf8')
      const baseDir = dirname(fullPath)
      let match: RegExpExecArray | null
      while ((match = linkPattern.exec(content)) !== null) {
        const raw = match[1].trim().split(/\s+/)[0]
        if (/^(https?:|mailto:|#|file:)/.test(raw)) continue
        const [target] = raw.split(/[?#]/)
        if (!target) continue
        const path = resolve(baseDir, target)
        // Local launch materials can exist under ignored docs/ but are absent in fresh clones.
        if (path === ignoredDocs || path.startsWith(ignoredDocs + sep) || !existsSync(path)) {
          broken.push({ file: rel, link: raw })
        }
      }
    }

    expect(broken).toEqual([])
  })
})
