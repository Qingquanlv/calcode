import { execFileSync } from 'node:child_process'
import { renameSync } from 'node:fs'
import { join } from 'node:path'

function buildVersion(file) {
  const output = execFileSync('otool', ['-arch', 'arm64', '-l', file], { encoding: 'utf8' })
  const build = output.split(/^Load command \d+$/m).find(command =>
    /\bcmd\s+LC_BUILD_VERSION\b/.test(command) && /\bplatform\s+(?:1|macos)\s/i.test(command)
  )
  const minos = build?.match(/\bminos\s+(\d+\.\d+(?:\.\d+)?)\s/)?.[1]
  const sdk = build?.match(/\bsdk\s+(\S+)/)?.[1]
  if (!minos || !sdk) throw new Error(`Missing macOS LC_BUILD_VERSION in ${file}`)
  const tools = [...build.matchAll(/\btool\s+(\S+)\s+version\s+(\S+)/g)]
    .flatMap(([, tool, version]) => ['-tool', tool, version])
  return { minos, sdk, tools }
}

export function afterPack({ appOutDir, electronPlatformName, packager }) {
  if (electronPlatformName !== 'darwin') return

  const name = packager.appInfo.productFilename
  const contents = join(appOutDir, `${name}.app`, 'Contents')
  const target = packager.config.mac.minimumSystemVersion
  const declared = execFileSync('plutil', [
    '-extract', 'LSMinimumSystemVersion', 'raw', '-o', '-', join(contents, 'Info.plist')
  ], { encoding: 'utf8' }).trim()
  if (declared !== target) {
    throw new Error(`Info.plist declares LSMinimumSystemVersion ${declared}, expected ${target}`)
  }

  const main = join(contents, 'MacOS', name)
  const helpers = ['calendar-helper', 'speech-helper'].map(helper => join(contents, 'Resources', helper))
  for (const file of [...helpers, main]) {
    let { minos, sdk, tools } = buildVersion(file)
    // electron-builder sets only the plist. Raise the packaged Electron launcher
    // before signing, preserving its SDK and linker metadata. Never lower a minimum.
    if (file === main && minos.localeCompare(target, 'en', { numeric: true }) < 0) {
      const output = `${main}.tmp`
      execFileSync('xcrun', [
        'vtool', '-arch', 'arm64', '-set-build-version', 'macos', target, sdk, ...tools, '-output', output, main
      ])
      renameSync(output, main)
      minos = buildVersion(main).minos
    }
    if (minos !== target) throw new Error(`${file} has minos ${minos}, expected ${target}`)
  }
}
