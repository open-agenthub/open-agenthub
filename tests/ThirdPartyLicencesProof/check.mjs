// Checks a finished frontend build against a second source of truth: the source maps, which the
// bundler writes independently of the module list the plugin reads. See README.md.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const [dist, url] = process.argv.slice(2)
if (!dist) throw new Error('usage: node check.mjs <dist with source maps> [url of the served notice]')

const notice = readFileSync(join(dist, 'licenses/third-party.txt'), 'utf8')
const assets = join(dist, 'assets')
const sources = new Set()
for (const name of readdirSync(assets).filter(name => name.endsWith('.map'))) {
  for (const source of JSON.parse(readFileSync(join(assets, name), 'utf8')).sources) {
    if (source?.includes('node_modules/')) sources.add(resolve(assets, source))
  }
}
if (!sources.size) throw new Error('no source maps: build with --sourcemap')

const packages = new Set()
const unlisted = []
const uncovered = new Map()
const flat = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')
const flatNotice = flat(notice)
for (const source of sources) {
  let dir = dirname(source)
  let manifest
  while (!manifest && dir !== dirname(dir)) {
    const path = join(dir, 'package.json')
    const candidate = existsSync(path) && JSON.parse(readFileSync(path, 'utf8'))
    if (candidate?.name && candidate.version) manifest = candidate
    else dir = dirname(dir)
  }
  const id = `${manifest.name}@${manifest.version}`
  if (!packages.has(id) && !notice.includes(`${id}\n  Licence: `)) unlisted.push(id)
  packages.add(id)
  // Holders named in the code itself: a port or a vendored file can have one its package does not name.
  if (!existsSync(source)) continue
  for (const [, holder] of readFileSync(source, 'utf8').matchAll(/(?:copyright(?: \(c\))?|\(c\)),? (?:by )?(\d{4}[^\n*]*)/gi)) {
    const name = flat(holder.replace(/^[\d\s,–-]+(present)?/i, '').replace(/^by /i, '').split(/[.()<]|all rights/i)[0]).trim()
    if (name && !flatNotice.includes(name)) uncovered.set(`${id}: ${holder.trim()}`, source)
  }
}

console.log(`${sources.size} bundled sources from ${packages.size} packages`)
console.log(`packages missing in the notice: ${unlisted.length ? [...new Set(unlisted)].join(', ') : 'none'}`)
console.log(`copyright holders in the code missing in the notice: ${uncovered.size || 'none'}`)
for (const [holder, source] of uncovered) console.log(`  ${holder}\n    ${source}`)

let served = true
if (url) {
  const response = await fetch(url)
  // The web server answers unknown paths with index.html and status 200, so the status proves nothing.
  served = Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(dist, 'licenses/third-party.txt')))
  console.log(`served at ${url}: ${response.status} ${response.headers.get('content-type')}, same bytes: ${served}`)
}
process.exitCode = unlisted.length || uncovered.size || !served ? 1 : 0
