import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

export const NOTICE_FILE = 'licenses/third-party.txt'

// Compared verbatim with the package's `license` field. An expression such as "(MIT OR GPL-3.0)"
// therefore fails too: which side applies is a decision for a person, who then lists that exact
// string here. Every entry can be combined with the AGPL-3.0 of this application.
export const ALLOWED_LICENSES = [
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  // Asks for the way to the source next to the binary form; every entry names its source.
  'MPL-2.0',
  // Fonts.
  'OFL-1.1'
]

// Texts a package owes its recipients but keeps outside a file the scan below finds. `header`
// takes the first comment of a source file: the minifier drops those comments from the bundle.
// A path that disappears with an upgrade fails the build, so this list cannot go stale unseen.
const EXTRA_TEXTS = {
  '@novnc/novnc': [
    { file: 'AUTHORS' },
    { file: 'docs/LICENSE.MPL-2.0' },
    { file: 'core/crypto/des.js', header: true },
    { file: 'core/decoders/tight.js', header: true }
  ],
  '@xterm/xterm': [{ file: 'css/xterm.css', header: true }]
}

// Packages that ship no licence text of their own, as 'name@version': 'why it may ship anyway'. The
// reason goes into the notice. Bound to the version, because the next one can have other contents.
export const LICENSE_TEXT_EXCEPTIONS = {}

// Modules a build tool generates have no path on disk, but their code is in the bundle as well.
const VIRTUAL_MODULES = [
  ['\0vite/', 'vite'],
  ['\0plugin-vue:', '@vitejs/plugin-vue'],
  ['\0rolldown/', 'rolldown']
]

const LICENSE_NAME = /^(licen[cs]e|copying|copyright|notice|third[-_]?party)/i
// The file with the package's own licence. NOTICE, THIRD_PARTY_NOTICES or LICENSE-THIRD-PARTY can
// hold nothing but the terms of other people's code, so they are collected but prove nothing here.
// A name this does not know fails the build, which costs a look; guessing would hide a missing text.
const OWN_LICENSE_NAME = /^(licen[cs]e|copying)([-_.](apache|bsd|isc|mit|mpl|ofl)([-_.]?\d+)*)?(\.(md|markdown|txt))?$/i
const CODE_NAME = /\.(?:[cm]?[jt]sx?|json|map|css)$/i
const read = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n').trim()

const licenseFiles = dir => readdirSync(dir, { withFileTypes: true })
  .filter(entry => entry.isFile() && LICENSE_NAME.test(entry.name) && !CODE_NAME.test(entry.name))
  .map(entry => join(dir, entry.name))
  .sort()

// Packages put name-less package.json files into subfolders to set "type"; those are not roots.
function readManifest(dir) {
  const path = join(dir, 'package.json')
  if (!existsSync(path)) return null
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  return manifest.name && manifest.version ? manifest : null
}

function resolveTool(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(candidate)) return candidate
    if (dir === dirname(dir)) return null
  }
}

function sourceOf({ repository, homepage, name, version }) {
  const url = (typeof repository === 'string' ? repository : repository?.url) || homepage || ''
  const npm = `https://www.npmjs.com/package/${name}/v/${version}`
  return url ? `${url.replace(/^git\+/, '')} (${npm})` : npm
}

/** Module ids of a bundle -> the packages they come from, with every licence text on the way. */
export function collectPackages(ids, root) {
  const packages = new Map()
  const problems = new Set()

  const add = (dir, manifest) => {
    if (!packages.has(dir)) packages.set(dir, { dir, manifest, files: new Set(licenseFiles(dir)) })
    return packages.get(dir)
  }

  for (const id of ids) {
    const tool = VIRTUAL_MODULES.find(([prefix]) => id.startsWith(prefix))
    if (tool) {
      const dir = resolveTool(tool[1], root)
      if (dir) add(dir, readManifest(dir))
      else problems.add(`${tool[1]}: generated code is bundled, but the package was not found`)
      continue
    }
    const path = id.replace(/^\0/, '').split('?')[0]
    if (!path.includes('/node_modules/')) {
      // Unknown generated code would otherwise be shipped without anybody noticing its licence.
      if (id.startsWith('\0') && !path.startsWith(root)) problems.add(`${JSON.stringify(id)}: generated module of unknown origin`)
      continue
    }
    // Code vendored inside a package (noVNC carries pako) has its licence in its own folder.
    const vendored = []
    let dir = dirname(path)
    let manifest = readManifest(dir)
    while (!manifest && !dir.endsWith('/node_modules')) {
      vendored.push(...licenseFiles(dir))
      dir = dirname(dir)
      manifest = readManifest(dir)
    }
    if (!manifest) {
      problems.add(`${path}: belongs to no package`)
      continue
    }
    const entry = add(dir, manifest)
    for (const file of vendored) entry.files.add(file)
  }
  return { packages: [...packages.values()], problems: [...problems] }
}

function textsOf({ dir, manifest, files }, problems) {
  const texts = [...files].sort().map(file => ({ label: relative(dir, file), text: read(file) }))
  if (manifest.name === 'vite') {
    // The rest of the file covers the dependencies of the build tool, which are not in the bundle.
    for (const entry of texts) entry.text = entry.text.split('\n# Licenses of bundled dependencies')[0].trim()
  }
  for (const { file, header } of EXTRA_TEXTS[manifest.name] ?? []) {
    const path = join(dir, file)
    const content = existsSync(path) ? read(path) : ''
    const text = header ? content.match(/^\/\*[\s\S]*?\*\//)?.[0] : content
    if (text) texts.push({ label: header ? `${file} (header)` : file, text })
    else problems.push(`${manifest.name}@${manifest.version}: ${file} no longer has the expected licence text`)
  }
  return texts.filter(entry => entry.text)
}

/** The notice for a set of module ids. Throws with every problem at once, not only the first. */
export function createNotice(ids, root, exceptions = LICENSE_TEXT_EXCEPTIONS) {
  const { packages, problems } = collectPackages(ids, root)
  const byText = new Map()
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const heading = ({ manifest }) => `${manifest.name}@${manifest.version}`
  packages.sort((a, b) => byName(heading(a), heading(b)))

  const list = []
  const seen = new Set()
  for (const entry of packages) {
    const name = heading(entry)
    // npm can install one version in two places.
    if (seen.has(name)) continue
    seen.add(name)
    const { license } = entry.manifest
    if (!ALLOWED_LICENSES.includes(license)) {
      problems.push(`${name}: licence ${JSON.stringify(license) ?? 'missing'} is not in ALLOWED_LICENSES`)
    }
    const hasOwnText = licenseFiles(entry.dir).some(file => OWN_LICENSE_NAME.test(basename(file)) && read(file))
    const reason = Object.hasOwn(exceptions, name) ? exceptions[name].trim() : ''
    if (!hasOwnText && !reason) problems.push(`${name}: no licence text of its own in the package`)
    // An exception nobody needs would silently cover the text going missing later.
    if (hasOwnText && reason) problems.push(`${name}: has a licence text, remove it from LICENSE_TEXT_EXCEPTIONS`)
    list.push(`${name}\n  Licence: ${license}\n  Source: ${sourceOf(entry.manifest)}${reason && `\n  No licence text in the package: ${reason}`}`)
    // Thirty packages of one project share one text; repeating it would bury the others.
    for (const { label, text } of textsOf(entry, problems)) {
      if (!byText.has(text)) byText.set(text, [])
      byText.get(text).push(`${name}: ${label}`)
    }
  }
  if (problems.length) {
    throw new Error(`Third-party licences (see docs/third-party-licences.md):\n- ${problems.join('\n- ')}`)
  }

  const rule = '='.repeat(80)
  return [
    'Third-party software in this application',
    '',
    'The web app contains the packages below. Their copyright notices and licence texts follow the',
    'list. The source of each package, in the version used, is available at the address given.',
    '',
    list.join('\n'),
    ...[...byText].flatMap(([text, users]) => ['', rule, ...users, rule, '', text]),
    ''
  ].join('\n')
}

/**
 * Writes the notice into the build, and fails the build when a package has no licence text of its
 * own or a licence nobody has approved.
 */
export function thirdPartyLicenses({ exceptions } = {}) {
  let root
  return {
    name: 'third-party-licenses',
    apply: 'build',
    configResolved(config) { root = config.root },
    generateBundle(_options, bundle) {
      // The module graph has the stylesheets and fonts, which no chunk lists; only the chunks have
      // the runtime that the bundler adds after the graph is complete.
      const ids = new Set(this.getModuleIds())
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') for (const id of Object.keys(output.modules)) ids.add(id)
      }
      let source
      try {
        source = createNotice(ids, root, exceptions)
      } catch (error) {
        this.error(error.message)
      }
      // Served as text/plain without a charset, which a browser reads as windows-1252; the byte
      // order mark keeps the names of authors readable on any web server.
      this.emitFile({ type: 'asset', fileName: NOTICE_FILE, source: `\uFEFF${source}` })
    }
  }
}
