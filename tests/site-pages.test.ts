import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const siteRoot = resolve(root, 'site')

const SITE_PAGES = [
  { locale: 'en', rel: 'site/index.html', alternate: './zh-CN/', cssHref: './assets/styles.css' },
  { locale: 'zh-CN', rel: 'site/zh-CN/index.html', alternate: '../', cssHref: '../assets/styles.css' }
] as const

describe('static site and GitHub Pages deployment', () => {
  it('ships site entrypoints, standalone CSS, favicon, .nojekyll, and Pages workflow', () => {
    for (const rel of [
      'site/.nojekyll',
      'site/index.html',
      'site/zh-CN/index.html',
      'site/assets/styles.css',
      'site/assets/favicon.svg',
      '.github/workflows/pages.yml'
    ]) {
      const fullPath = resolve(root, rel)
      expect(existsSync(fullPath), `${rel} should exist`).toBe(true)
    }

    expect(readFileSync(resolve(root, 'site/assets/styles.css'), 'utf8').length).toBeGreaterThan(1000)

    const workflow = readFileSync(resolve(root, '.github/workflows/pages.yml'), 'utf8')
    expect(workflow).toContain('pages: write')
    expect(workflow).toContain('id-token: write')
    expect(workflow).toContain('actions/configure-pages@v5')
    expect(workflow).toContain('actions/upload-pages-artifact@v3')
    expect(workflow).toContain('actions/deploy-pages@v4')
    expect(workflow).toContain('path: site')
  })

  it.each(SITE_PAGES)('keeps %s page self-contained with valid local assets, links, and script', ({ rel, alternate, cssHref }) => {
    const fullPath = resolve(root, rel)
    const baseDir = dirname(fullPath)
    const html = readFileSync(fullPath, 'utf8')

    // No external script/stylesheet CDNs or huge base64 blobs in tracked HTML.
    expect(html).not.toMatch(/<script[^>]+src=["']https?:\/\//i)
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:\/\//i)
    expect(html).not.toContain('data:image/')
    expect(html).not.toContain('gstatic.com')

    // Includes local stylesheet, bilingual switch, and top-right GitHub repo link.
    expect(html).toContain(`href="${cssHref}"`)
    expect(html).toContain(`href="${alternate}"`)
    expect(html).toContain('https://github.com/Qingquanlv/calcode')

    // Verify every relative asset reference in HTML attributes, inline url(...), and JS IMG map exists inside site/.
    const assetRefs = new Set<string>()
    for (const match of html.matchAll(/(?:src|href)=["'](\.\.?\/assets\/[^"']+)["']/g)) {
      assetRefs.add(match[1])
    }
    for (const match of html.matchAll(/url\(['"](\.\.?\/assets\/[^'"]+)['"]\)/g)) {
      assetRefs.add(match[1])
    }
    for (const match of html.matchAll(/['"](\.\.?\/assets\/[^'"]+)['"]/g)) {
      assetRefs.add(match[1])
    }

    expect(assetRefs.size).toBeGreaterThanOrEqual(8)
    for (const ref of assetRefs) {
      const target = resolve(baseDir, ref)
      expect(target.startsWith(siteRoot + sep), `${ref} should stay inside site/`).toBe(true)
      expect(existsSync(target), `${rel} -> ${ref} should exist`).toBe(true)
    }

    // Validate inline script parses cleanly.
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch, `${rel} should have inline script`).not.toBeNull()
    expect(() => new Function(scriptMatch![1])).not.toThrow()
  })

  it.each(SITE_PAGES)('publishes v1.0.0-preview.2 multi-platform download links in %s page', ({ rel }) => {
    const html = readFileSync(resolve(root, rel), 'utf8')
    const base = 'https://github.com/Qingquanlv/calcode/releases/download/v1.0.0-preview.2'

    expect(html).toContain('https://github.com/Qingquanlv/calcode/releases/tag/v1.0.0-preview.2')
    for (const asset of [
      'CalCode-1.0.0-arm64.dmg',
      'CalCode-Setup-1.0.0-win-x64.exe',
      'CalCode-Setup-1.0.0-win-arm64.exe',
      'CalCode-Portable-1.0.0-win-x64.exe',
      'CalCode-1.0.0-android-debug.apk',
      'SHA256SUMS.txt'
    ]) {
      expect(html, `${rel} should link ${asset}`).toContain(`${base}/${asset}`)
    }
    expect(html).not.toContain('Windows 源码运行')
    expect(html).not.toContain('Windows from source')
  })
})
