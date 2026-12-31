import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const ENTRY_FILE = join(ROOT_DIR, 'src', 'worker', 'index.ts')
const OUT_DIR = join(ROOT_DIR, 'out', 'worker')
const OUT_FILE = 'calcode-worker.mjs'
const SHA_FILE = 'calcode-worker.sha256'

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
  'node:sqlite'
])

export async function buildSingleFileWorker() {
  mkdirSync(OUT_DIR, { recursive: true })
  await build({
    configFile: false,
    logLevel: 'warn',
    resolve: {
      alias: {
        '@shared': join(ROOT_DIR, 'src', 'shared'),
        '@main': join(ROOT_DIR, 'src', 'main')
      }
    },
    build: {
      outDir: OUT_DIR,
      emptyOutDir: false,
      target: 'node22',
      minify: true,
      sourcemap: false,
      lib: {
        entry: ENTRY_FILE,
        formats: ['es'],
        fileName: () => OUT_FILE
      },
      rollupOptions: {
        external: (id) => NODE_BUILTINS.has(id) || id.startsWith('node:'),
        output: {
          codeSplitting: false
        }
      }
    }
  })

  const bundlePath = join(OUT_DIR, OUT_FILE)
  const code = readFileSync(bundlePath, 'utf8')
  const sha256 = createHash('sha256').update(code, 'utf8').digest('hex')
  writeFileSync(join(OUT_DIR, SHA_FILE), `${sha256}\n`, 'utf8')
  return {
    bundlePath,
    bytes: Buffer.byteLength(code, 'utf8'),
    sha256
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false
  const a = resolve(process.argv[1])
  const b = resolve(fileURLToPath(import.meta.url))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
})()

if (isMain) {
  const res = await buildSingleFileWorker()
  console.log(
    `Built single-file worker out/worker/${OUT_FILE} (${(res.bytes / 1024).toFixed(1)} KB, sha256:${res.sha256.slice(0, 12)})`
  )
}
