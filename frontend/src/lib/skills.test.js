import { describe, expect, it } from 'vitest'
import { compareTexts } from './text-diff.js'
import { ago, guideText, libraryWords, savedByWords, skillTitle, skillsFromLocation, skillsPath, versionChanges } from './skills.js'

const marks = rows => rows.map(r => r.kind === 'hunk' ? r.text : r.mark + r.text)

describe('comparing two texts', () => {
  it('shows what was replaced with three lines around it and folds the rest', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const after = [...before]; after[9] = 'new ten'; after.push('the end')
    expect(marks(compareTexts(before.join('\n'), after.join('\n')))).toEqual([
      '6 lines without a change', 'line 7', 'line 8', 'line 9', '-line 10', '+new ten', 'line 11', 'line 12', 'line 13',
      '4 lines without a change', 'line 18', 'line 19', 'line 20', '+the end'])
  })

  it('numbers removed lines as in the old text and all others as in the new one', () => {
    expect(compareTexts('a\nb\nc', 'x\na\nc').map(r => [r.mark, r.number, r.text])).toEqual([['+', 1, 'x'], ['', 2, 'a'], ['-', 2, 'b'], ['', 3, 'c']])
  })

  it('has nothing to say about equal, empty and missing texts', () => {
    expect(compareTexts('', '')).toEqual([])
    expect(compareTexts(undefined, 'a\n').map(r => r.mark + r.text)).toEqual(['+a'])
    expect(compareTexts('a\n', 'a').filter(r => r.kind && r.kind !== 'hunk')).toEqual([])
  })

  it('puts any two texts together again from its rows', () => {
    let seed = 7
    const random = n => (seed = (seed * 48271) % 2147483647) % n
    for (let run = 0; run < 200; run++) {
      const text = () => Array.from({ length: 1 + random(9) }, () => 'abc'[random(3)])
      const a = text(), b = text()
      // Short enough that nothing is folded away but what is equal anyway.
      const rows = compareTexts(a.join('\n'), b.join('\n'))
      if (rows.some(r => r.kind === 'hunk')) continue
      expect(rows.filter(r => r.kind !== 'addition').map(r => r.text)).toEqual(a)
      expect(rows.filter(r => r.kind !== 'deletion').map(r => r.text)).toEqual(b)
    }
  })

  it('does not build its table for two long texts without a line in common', () => {
    const long = word => Array.from({ length: 20000 }, (_, i) => word + i).join('\n')
    expect(compareTexts(long('a'), long('b'))).toHaveLength(40000)
  })
})

describe('words for skills', () => {
  it('reads a name as words', () => {
    expect(skillTitle('checkout-double-invoice')).toBe('Checkout double invoice')
  })

  it('names who saved something only as far as the hub did', () => {
    expect(savedByWords({ kind: 'you' })).toBe('you')
    expect(savedByWords({ kind: 'session', name: 'Two invoices' })).toBe('the session “Two invoices”')
    expect(savedByWords({ kind: 'session', name: null })).toBe('a session')
    expect(savedByWords({ kind: 'person', name: 'alice' })).toBe('alice')
    expect(savedByWords({ kind: 'person' })).toBe('somebody else')
    expect(savedByWords(null)).toBe('somebody else')
  })

  it('says how long ago, also with a clock that is behind', () => {
    const now = Date.parse('2027-01-10T12:00:00Z')
    expect(['2027-01-10T12:05:00Z', '2027-01-10T11:20:00Z', '2027-01-10T11:00:00Z', '2027-01-09T11:00:00Z', '2027-01-05T12:00:00Z'].map(t => ago(t, now)))
      .toEqual(['just now', '40 minutes ago', '1 hour ago', 'yesterday', '5 days ago'])
  })

  it('names a library, also that of a deleted project', () => {
    expect(libraryWords({ key: 'project:1', name: 'Web shop' }).name).toBe('Web shop')
    expect(libraryWords({ key: 'project:2', name: null }).name).toBe('From a deleted project')
    expect(libraryWords({ key: 'everyone', name: null }).name).toBe('Organisation')
  })

  it('leaves out the block for the agent and nothing else', () => {
    expect(guideText('---\nname: a\n---\n\n# A\n\n---\n\nrest')).toBe('# A\n\n---\n\nrest')
    expect(guideText('# A\n---\nb\n---\n')).toBe('# A\n---\nb\n---\n')
  })

  it('compares the guide and every file', () => {
    const before = { content: '# A', files: [{ path: 'old.sh', content: 'x' }, { path: 'same.sh', content: 's' }] }
    const after = { content: '# B', files: [{ path: 'new.sh', content: 'y' }, { path: 'same.sh', content: 's' }] }
    expect(versionChanges(before, after).map(c => [c.path, c.state, c.count])).toEqual([
      ['SKILL.md', '', '1 added, 1 removed'], ['new.sh', 'new file', '1 added, 0 removed'], ['old.sh', 'removed', '0 added, 1 removed']])
  })

  it('keeps the open skill and the session in the address', () => {
    for (const at of [{ id: null, session: null }, { id: 'a b', session: null }, { id: 'x', session: 's1' }]) {
      const url = new URL('http://h' + skillsPath(at))
      expect(skillsFromLocation(url)).toEqual(at)
    }
  })
})
