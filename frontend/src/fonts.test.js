import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('bundled fonts', () => {
  // The SIL Open Font License asks for the copyright and the licence with every copy, and a build is
  // one. The packages' own LICENSE files do not get into it.
  it('come with their copyright and licence', () => {
    const notice = read('../public/licenses/fonts.txt')
    const names = Object.keys(JSON.parse(read('../package.json')).dependencies).filter(name => name.startsWith('@fontsource'))
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const copyright = read(`../node_modules/${name}/LICENSE`).split('\n')[0].trim()
      expect(notice, name).toContain(`${name}\n  ${copyright}\n`)
    }
    expect(notice).toContain('SIL OPEN FONT LICENSE Version 1.1')
  })
})
