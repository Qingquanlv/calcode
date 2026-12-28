import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULT_RENDERER_DIR = join(ROOT_DIR, 'out', 'renderer')
const DEFAULT_OUTPUT_DIR = join(ROOT_DIR, 'dist', 'android-web')
const ANDROID_DIR = join(ROOT_DIR, 'android')
const ANDROID_ASSETS_WWW = join(ANDROID_DIR, 'app', 'src', 'main', 'assets', 'www')
const ANDROID_APP_ID = 'com.calcode.android'
const ANDROID_APP_NAME = 'CalCode'
const ANDROID_REMOTE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https: http: ws://localhost:* http://localhost:*"

export function patchAndroidIndexHtml(html) {
  let out = html
  // Add mobile safe-area + interactive-widget viewport & mobile meta tags only in Android WebView bundle
  out = out.replace(
    /<meta\s+name="viewport"[^>]*>/i,
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content" />\n    <meta name="mobile-web-app-capable" content="yes" />\n    <meta name="theme-color" content="#F5F6F7" />'
  )
  // Allow HTTPS (and private-range HTTP gated by MainActivity.kt & validateRemoteUrl) only in Android bundle,
  // keeping the desktop Electron index.html CSP strictly locked down.
  out = out.replace(
    /<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i,
    `<meta http-equiv="Content-Security-Policy" content="${ANDROID_REMOTE_CSP}" />`
  )
  return out
}

/**
 * Downlevel Tailwind CSS v4 output for older Android System WebViews (e.g. Chromium 88-98 on
 * Android 10-12 devices and emulators such as MuMu which ship WebView 95):
 * 1. Unwrap CSS Cascade `@layer` blocks (Chrome < 99 ignores every rule inside `@layer`).
 * 2. Replace standalone `translate`/`rotate`/`scale` properties (Chrome 104+) with `transform`.
 * 3. Transpile `oklch`/`oklab`, CSS nesting, modern color syntax & range media queries via lightningcss.
 */
export function downlevelAndroidCss(css, filename = 'index.css') {
  const postcss = require('postcss')
  const lightningcss = require('lightningcss')

  const root = postcss.parse(css)
  // Unwrap @layer blocks in source order (properties -> theme -> base -> components -> utilities)
  root.walkAtRules('layer', (atRule) => {
    if (atRule.nodes && atRule.nodes.length > 0) {
      atRule.replaceWith(atRule.nodes)
    } else {
      atRule.remove()
    }
  })
  // Chrome < 108 ignores dvh/svh/lvh; replace with vh so viewport sizing never collapses to auto
  root.walkDecls((decl) => {
    if (/\d(?:dvh|svh|lvh)\b/.test(decl.value)) {
      decl.value = decl.value.replace(/(\d)(?:dvh|svh|lvh)\b/g, '$1vh')
    }
  })
  // Replace Chrome 104+ individual transform properties with classic `transform` when safe
  root.walkRules((rule) => {
    let hasTransform = false
    rule.walkDecls('transform', () => {
      hasTransform = true
    })
    if (hasTransform) return
    rule.walkDecls((decl) => {
      if (decl.prop === 'translate' && decl.value.includes('--tw-translate-x')) {
        decl.prop = 'transform'
        decl.value = 'translate(var(--tw-translate-x, 0), var(--tw-translate-y, 0))'
      } else if (decl.prop === 'rotate' && !decl.value.includes('var(')) {
        decl.prop = 'transform'
        decl.value = `rotate(${decl.value})`
      } else if (decl.prop === 'scale' && !decl.value.includes('var(')) {
        decl.prop = 'transform'
        decl.value = `scale(${decl.value.trim().split(/\s+/).join(', ')})`
      }
    })
  })

  const transformed = lightningcss.transform({
    filename,
    code: Buffer.from(root.toString(), 'utf8'),
    minify: true,
    targets: { chrome: 88 << 16 }
  })
  return transformed.code.toString('utf8')
}

function probeCommand(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 4_000 })
  if (res.error) return { available: false, detail: null }
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
  const firstLine = output.split(/\r?\n/).find((line) => line.trim().length > 0) ?? null
  return {
    available: res.status === 0,
    detail: firstLine ? firstLine.slice(0, 120) : null
  }
}

export function diagnoseAndroidToolchain(options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR
  const env = options.env ?? process.env
  const probe = options.probe ?? probeCommand

  const androidSdkDir = env.ANDROID_HOME?.trim() || env.ANDROID_SDK_ROOT?.trim() || null
  const rendererIndex = join(rootDir, 'out', 'renderer', 'index.html')
  const androidProjectBuild = join(rootDir, 'android', 'app', 'build.gradle.kts')
  const nativeBridgeFile = join(
    rootDir,
    'android',
    'app',
    'src',
    'main',
    'java',
    'com',
    'calcode',
    'android',
    'CalCodeBridge.kt'
  )

  const java = probe('java', ['-version'])
  const gradle = probe('gradle', ['--version'])
  const adb = probe('adb', ['version'])

  const missingForApk = []
  if (!java.available) missingForApk.push('JDK 17+ (java)')
  if (!androidSdkDir || !existsSync(androidSdkDir)) {
    missingForApk.push('Android SDK (ANDROID_HOME / ANDROID_SDK_ROOT)')
  }
  const hasGradleWrapper = existsSync(join(rootDir, 'android', 'gradlew'))
  if (!gradle.available && !hasGradleWrapper) {
    missingForApk.push('Gradle 8.x (gradle or android/gradlew)')
  }

  return {
    webBundleReady: existsSync(rendererIndex),
    androidProjectReady: existsSync(androidProjectBuild),
    nativeBridgeReady: existsSync(nativeBridgeFile),
    androidSdkConfigured: Boolean(androidSdkDir && existsSync(androidSdkDir)),
    tools: {
      java,
      gradle,
      adb
    },
    apkPackagingReady: missingForApk.length === 0,
    missingForApk
  }
}

function collectFilesRecursively(dirPath, rootPath = dirPath) {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )
  const files = []
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(full, rootPath))
    } else if (entry.isFile()) {
      const rel = relative(rootPath, full).replace(/\\/g, '/')
      const buf = readFileSync(full)
      files.push({
        path: rel,
        bytes: statSync(full).size,
        sha256: createHash('sha256').update(buf).digest('hex')
      })
    }
  }
  return files
}

export function stageAndroidWebBundle(options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR
  const rendererDir = options.rendererDir ?? join(rootDir, 'out', 'renderer')
  const outputDir = options.outputDir ?? join(rootDir, 'dist', 'android-web')
  const syncNativeAssets = options.syncNativeAssets ?? true
  const pkgPath = join(rootDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

  const indexPath = join(rendererDir, 'index.html')
  if (!existsSync(indexPath)) {
    throw new Error(
      `Renderer build output not found at ${indexPath}. Run "npm run build" first.`
    )
  }

  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(outputDir, { recursive: true })
  cpSync(rendererDir, outputDir, { recursive: true })

  const stagedIndexPath = join(outputDir, 'index.html')
  writeFileSync(stagedIndexPath, patchAndroidIndexHtml(readFileSync(stagedIndexPath, 'utf8')), 'utf8')

  const stagedAssetsDir = join(outputDir, 'assets')
  if (existsSync(stagedAssetsDir)) {
    for (const entry of readdirSync(stagedAssetsDir)) {
      if (!entry.endsWith('.css')) continue
      const cssPath = join(stagedAssetsDir, entry)
      const downleveled = downlevelAndroidCss(readFileSync(cssPath, 'utf8'), entry)
      writeFileSync(cssPath, downleveled, 'utf8')
    }
  }

  const appIconSrc = join(rootDir, 'build', 'icon.png')
  if (existsSync(appIconSrc)) {
    mkdirSync(join(outputDir, 'icons'), { recursive: true })
    cpSync(appIconSrc, join(outputDir, 'icons', 'icon-512.png'))
    if (syncNativeAssets && existsSync(join(rootDir, 'android', 'app'))) {
      const mipmapDir = join(rootDir, 'android', 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi')
      mkdirSync(mipmapDir, { recursive: true })
      cpSync(appIconSrc, join(mipmapDir, 'ic_launcher.png'))
    }
  }

  const webManifest = {
    name: 'CalCode',
    short_name: 'CalCode',
    description: pkg.description,
    start_url: './index.html',
    display: 'standalone',
    orientation: 'any',
    background_color: '#F4F6F9',
    theme_color: '#245BDB',
    icons: existsSync(appIconSrc)
      ? [
          {
            src: './icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable'
          }
        ]
      : []
  }
  writeFileSync(
    join(outputDir, 'manifest.webmanifest'),
    JSON.stringify(webManifest, null, 2) + '\n',
    'utf8'
  )

  const files = collectFilesRecursively(outputDir)
  const runtimeDescriptor = {
    schemaVersion: 2,
    appId: ANDROID_APP_ID,
    appName: ANDROID_APP_NAME,
    version: pkg.version,
    targetPlatform: 'android',
    architecture: 'remote-client-only',
    protocolVersion: 1,
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files
  }
  writeFileSync(
    join(outputDir, 'calcode-android.json'),
    JSON.stringify(runtimeDescriptor, null, 2) + '\n',
    'utf8'
  )

  if (syncNativeAssets && existsSync(join(rootDir, 'android', 'app'))) {
    const assetsTarget = join(rootDir, 'android', 'app', 'src', 'main', 'assets', 'www')
    rmSync(assetsTarget, { recursive: true, force: true })
    mkdirSync(assetsTarget, { recursive: true })
    cpSync(outputDir, assetsTarget, { recursive: true })
  }

  return {
    outputDir,
    fileCount: files.length,
    totalBytes: runtimeDescriptor.totalBytes,
    version: pkg.version
  }
}

function runCli() {
  const args = process.argv.slice(2)
  const isDoctor = args.includes('--doctor')
  const isJson = args.includes('--json')
  const wantPackage = args.includes('--package')
  const outIdx = args.indexOf('--out')
  const customOut = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : DEFAULT_OUTPUT_DIR

  if (isDoctor) {
    const report = diagnoseAndroidToolchain()
    if (isJson) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log('CalCode Android Toolchain Doctor')
      console.log(`- Renderer bundle ready: ${report.webBundleReady ? 'yes' : 'no'}`)
      console.log(`- Android Gradle project ready: ${report.androidProjectReady ? 'yes' : 'no'}`)
      console.log(`- Kotlin WebView bridge ready: ${report.nativeBridgeReady ? 'yes' : 'no'}`)
      console.log(`- Android SDK configured: ${report.androidSdkConfigured ? 'yes' : 'no'}`)
      console.log(`- Java: ${report.tools.java.available ? report.tools.java.detail : 'missing'}`)
      console.log(`- Gradle: ${report.tools.gradle.available ? report.tools.gradle.detail : 'missing'}`)
      console.log(`- adb: ${report.tools.adb.available ? report.tools.adb.detail : 'missing'}`)
      if (!report.apkPackagingReady) {
        console.log(`- Missing for local APK build: ${report.missingForApk.join(', ')}`)
      }
    }
    return
  }

  const staged = stageAndroidWebBundle({
    rendererDir: DEFAULT_RENDERER_DIR,
    outputDir: customOut
  })
  console.log(
    `Staged CalCode Android WebView bundle v${staged.version} (${staged.fileCount} files, ${staged.totalBytes} bytes) -> ${relative(ROOT_DIR, staged.outputDir) || staged.outputDir}`
  )

  if (wantPackage) {
    const doctor = diagnoseAndroidToolchain()
    if (!doctor.apkPackagingReady) {
      console.error(
        `Cannot package APK in this environment. Missing prerequisites: ${doctor.missingForApk.join(', ')}`
      )
      process.exitCode = 1
      return
    }
    const gradlew = join(ANDROID_DIR, 'gradlew')
    const gradleCmd = existsSync(gradlew) ? gradlew : 'gradle'
    const buildApk = spawnSync(gradleCmd, ['assembleDebug'], {
      cwd: ANDROID_DIR,
      stdio: 'inherit'
    })
    process.exitCode = buildApk.status ?? 1
    if (buildApk.status === 0) {
      console.log('Built debug APK -> android/app/build/outputs/apk/debug/app-debug.apk')
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
