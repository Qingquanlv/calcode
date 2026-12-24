import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8')
const { packages } = JSON.parse(read('package-lock.json'))
const directories = new Set(Object.keys(packages).filter(dir => dir && !packages[dir].dev))

// The CSS and bundler runtime ship in the renderer even though the tools are dev dependencies.
directories.add('node_modules/tailwindcss')
const nested = 'node_modules/vite/node_modules/rolldown'
directories.add(packages[nested] ? nested : 'node_modules/rolldown')

const groups = new Map()
const noticeFile = /^(?:third[-_ ]party[-_ ])?(?:licen[cs]es?|notices?|copying|copyright)(?:\.(?:txt|md))?$/i
for (const dir of [...directories].sort()) {
  const { name, version } = JSON.parse(read(dir, 'package.json'))
  const locked = packages[dir]
  const expectedName = locked?.name ?? dir.split('node_modules/').at(-1)
  if (!locked || version !== locked.version || name !== expectedName) {
    throw new Error(`Installed package at ${dir} does not match package-lock.json. Run npm ci.`)
  }
  const files = readdirSync(join(root, dir)).filter(file => noticeFile.test(file)).sort()
  const texts = files.map(file => read(dir, file).trim())
  if (!files.some(file => /licen[cs]e|copying/i.test(file)) || texts.some(text => !text)) {
    throw new Error(`Missing license text for ${name}@${version}. Review this package before distributing.`)
  }
  const license = texts.join('\n\n')
  if (!groups.has(license)) groups.set(license, [])
  groups.get(license).push(`${name}@${version}`)
}

const sections = [read('THIRD_PARTY_NOTICES.md').trim(), '## Package licenses']
for (const [license, names] of groups) {
  sections.push(names.sort().join('\n'), license)
}
mkdirSync(join(root, 'resources'), { recursive: true })
writeFileSync(join(root, 'resources', 'THIRD_PARTY_NOTICES.txt'), sections.join('\n\n') + '\n')
console.log(`Collected ${directories.size} packages in ${groups.size} license groups.`)
