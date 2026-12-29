import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { build } from 'vite'
import { ALLOWED_LICENSES, createNotice, NOTICE_FILE, thirdPartyLicenses } from './third-party-licenses.js'

let root

function write(files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content))
  }
}

const pkg = (name, license, files = { LICENSE: `Copyright ${name} authors` }) => write({
  [`node_modules/${name}/package.json`]: { name, version: '1.0.0', license, type: 'module', main: 'index.js' },
  [`node_modules/${name}/index.js`]: `export default '${name} code'`,
  ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`node_modules/${name}/${path}`, text]))
})

// The real bundler: which modules reach the plugin is the part a stub would get wrong.
async function notice(main) {
  write({ 'index.html': '<script type="module" src="/main.js"></script>', 'main.js': main })
  // The fixture has no build tool of its own, whose generated helpers are in every bundle.
  for (const tool of ['vite', 'rolldown']) pkg(tool, 'MIT')
  const result = await build({
    root, configFile: false, logLevel: 'silent', build: { write: false }, plugins: [thirdPartyLicenses()]
  })
  return result.output.find(output => output.fileName === NOTICE_FILE).source
}

beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'licences-'))) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('third-party licence notice', () => {
  it('lists bundled packages, scripts and stylesheets, and no others', async () => {
    pkg('used', 'MIT', { LICENSE: 'Copyright used authors', NOTICE: 'Notice of used' })
    pkg('styles', 'ISC', { 'LICENSE.md': 'Copyright styles authors', 'main.css': 'a{color:red}' })
    pkg('unused', 'GPL-3.0-only')
    const text = await notice(`import used from 'used'; import 'styles/main.css'; console.log(used)`)
    expect(text).toContain('used@1.0.0\n  Licence: MIT\n  Source: https://www.npmjs.com/package/used/v/1.0.0')
    expect(text).toContain('Copyright used authors')
    expect(text).toContain('Notice of used')
    expect(text).toContain('Copyright styles authors')
    expect(text).not.toContain('unused')
  })

  it('includes the licence of code vendored inside a package', async () => {
    pkg('outer', 'MIT', {
      LICENSE: 'Copyright outer authors',
      'vendor/inner/LICENSE': 'Copyright inner authors',
      'vendor/inner/lib/code.js': `export default 'inner code'`
    })
    expect(await notice(`import inner from 'outer/vendor/inner/lib/code.js'; console.log(inner)`)).toContain('Copyright inner authors')
  })

  it.each(['GPL-3.0-only', 'UNLICENSED', '(MIT OR GPL-3.0-only)', undefined])('fails the build for licence %s', async license => {
    pkg('bad', license)
    await expect(notice(`import bad from 'bad'; console.log(bad)`)).rejects.toThrow(/bad@1\.0\.0: licence .*ALLOWED_LICENSES/)
  })

  it('fails the build for a package without a licence text', async () => {
    pkg('silent', 'MIT', {})
    await expect(notice(`import silent from 'silent'; console.log(silent)`)).rejects.toThrow('silent@1.0.0: no licence text')
  })

  it('fails when an extra text of a known package has moved', () => {
    pkg('@xterm/xterm', 'MIT')
    expect(() => createNotice([join(root, 'node_modules/@xterm/xterm/index.js')], root)).toThrow('css/xterm.css no longer has')
  })

  it('fails for generated code of unknown origin', () => {
    expect(() => createNotice(['\0some-plugin/helper'], root)).toThrow('unknown origin')
  })

  it('allows only licences that were reviewed', () => {
    expect(ALLOWED_LICENSES).toEqual(['Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT', 'MPL-2.0', 'OFL-1.1'])
  })
})
