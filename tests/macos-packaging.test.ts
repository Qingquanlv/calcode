import { readFileSync, renameSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Packager } from 'electron-builder'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const run = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFileSync: run }))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), renameSync: vi.fn()
}))

const root = join(import.meta.dirname, '..')
const hook = './scripts/align-macos-version.mjs'
const { afterPack } = await import(pathToFileURL(join(root, hook)).href)
const check = () => afterPack({
  appOutDir: 'dist/mac-arm64',
  electronPlatformName: 'darwin',
  packager: { appInfo: { productFilename: 'CalCode' }, config: { mac: { minimumSystemVersion: '14.0' } } }
})

function loadCommands(minos: string) {
  return `Load command 11
      cmd LC_BUILD_VERSION
  cmdsize 32
 platform 1
    minos ${minos}
      sdk 26.5
   ntools 1
     tool 4
  version 24.0
Load command 12
      cmd LC_MAIN`
}

describe.skipIf(process.platform === 'win32')('macOS packaging', () => {
  it('runs native builds and repository checks on Intel macOS under the required check name', () => {
    const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
    const job = workflow.split(/^  macos:$/m)[1]?.split(/^  \w+:/m)[0]
    expect(job).toMatch(/^    runs-on: macos-\d+-intel$/m)
    expect(job).toContain('name: macOS / Node 24')
    expect(job).toMatch(/- run: npm run build:helper\s+- run: npm run check$/m)
  })

  describe('macOS deployment target', () => {
  let versions: Record<string, string>
  beforeEach(() => {
    vi.clearAllMocks()
    versions = { CalCode: '14.0', 'calendar-helper': '14.0', 'speech-helper': '14.0' }
    vi.mocked(renameSync).mockImplementation(() => { versions.CalCode = '14.0' })
    run.mockImplementation((command: string, args: string[]) => {
      if (command === 'plutil') return '14.0\n'
      if (command === 'otool') return loadCommands(versions[basename(args.at(-1)!)])
    })
  })

  it('declares macOS 14.0 for the app and both Swift helpers', async () => {
    const builder = new Packager({ projectDir: root })
    await builder.validateConfig()
    const target = builder.config.mac?.minimumSystemVersion
    expect(target).toBe('14.0')
    expect(builder.config.afterPack).toBe(hook)
    const files = Array.isArray(builder.config.files)
      ? builder.config.files
      : builder.config.files
        ? [builder.config.files]
        : []
    const filters = files.flatMap(entry =>
      typeof entry === 'string' ? [entry] : entry.filter ?? []
    )
    expect(filters).toContain('!node_modules/**/*')

    const script = readFileSync(join(root, 'scripts/build-calendar-helper.sh'), 'utf8')
    const targets = [...script.matchAll(/-target\s+arm64-apple-macosx([\d.]+)/g)]
    expect(targets.map(match => match[1])).toEqual([target, target])
  })

  it('raises only the packaged Electron launcher and preserves its SDK and linker', () => {
    versions.CalCode = '13.0'
    check()
    const main = 'dist/mac-arm64/CalCode.app/Contents/MacOS/CalCode'
    expect(run).toHaveBeenCalledWith('xcrun', [
      'vtool', '-arch', 'arm64', '-set-build-version', 'macos', '14.0', '26.5',
      '-tool', '4', '24.0', '-output', main + '.tmp', main
    ])
    expect(renameSync).toHaveBeenCalledWith(main + '.tmp', main)
  })

  it('checks the launcher again after vtool runs', () => {
    versions.CalCode = '13.0'
    vi.mocked(renameSync).mockImplementationOnce(() => {})
    expect(check).toThrow('CalCode has minos 13.0')
  })

  it('leaves an already aligned launcher unchanged', () => {
    check()
    expect(renameSync).not.toHaveBeenCalled()
  })

  it('rejects the original 13.0 bundle declaration', () => {
    run.mockReturnValueOnce('13.0\n')
    expect(check).toThrow(/LSMinimumSystemVersion 13\.0/)
  })

  it.each(['CalCode', 'calendar-helper', 'speech-helper'])('never lowers a newer minimum for %s', file => {
    versions[file] = '14.1'
    expect(check).toThrow(`${file} has minos 14.1`)
    expect(renameSync).not.toHaveBeenCalled()
  })

  it('rejects a helper built for an older target without rewriting it', () => {
    versions['calendar-helper'] = '13.0'
    expect(check).toThrow('calendar-helper has minos 13.0')
    expect(renameSync).not.toHaveBeenCalled()
  })

  it('rejects missing deployment information even when an SDK is present', () => {
    versions['speech-helper'] = ''
    expect(check).toThrow(/LC_BUILD_VERSION.*speech-helper/)
  })
  })
})
