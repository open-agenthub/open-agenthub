// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ALL_MARKDOWN_PAYLOADS, assertInert } from '../../lib/render-safety.fixtures.js'

const api = vi.hoisted(() => ({ skillLibraries: vi.fn(), browseSkills: vi.fn(), skill: vi.fn(), skillVersions: vi.fn(), skillVersion: vi.fn(), restoreSkillVersion: vi.fn() }))
vi.mock('../../api.js', () => ({ api }))
vi.mock('../../lib/mermaid.js', () => ({ renderMermaidBlocks: vi.fn() }))
import SkillsPage from './SkillsPage.vue'

const now = new Date().toISOString()
const row = (id, more = {}) => ({ id, name: `skill-${id}`, description: `About ${id}`, library: 'personal', version: 1, fileCount: 0, savedBy: { kind: 'you' }, comment: '', createdAt: now, updatedAt: now, mine: true, ...more })
const LIBRARIES = { total: 3, recent: 3, searchByMeaning: false, libraries: [{ key: 'project:p1', name: 'Web shop', count: 2, recent: 2 }, { key: 'personal', name: null, count: 1, recent: 1 }, { key: 'everyone', name: null, count: 1, recent: 0 }] }
const full = (version, content, more = {}) => ({ id: 'a', name: 'skill-a', description: 'About a', owner: 'me', mine: true, version, content, files: [], ...more })
const openSettings = vi.fn()
let wrapper
async function open(path = '/skills') {
  history.replaceState({}, '', path)
  wrapper = mount(SkillsPage, { attachTo: document.body, global: { provide: { openSettings } } })
  await flushPromises()
  return wrapper
}
const asked = () => api.browseSkills.mock.calls.map(([q]) => q)

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  api.skillLibraries.mockResolvedValue(LIBRARIES)
  api.browseSkills.mockImplementation(async q => ({ items: [row('a', { library: 'project:p1' }), row('b')], total: 2, nextOffset: null, session: q.session ? { id: q.session, title: 'Two invoices', usable: 2, saved: 1 } : null }))
  api.skill.mockResolvedValue(full(3, '# three'))
  api.skillVersions.mockResolvedValue([3, 2, 1].map(version => ({ version, comment: version === 3 ? 'Shorter' : '', createdAt: now, savedBy: { kind: 'session' } })))
  api.skillVersion.mockImplementation(async (_, version) => full(version, `# ${['', 'one', 'two', 'three'][version]}`))
})
afterEach(() => { wrapper?.unmount(); vi.useRealTimers() })

describe('the list', () => {
  it('starts with what was learned in all libraries, each skill with its library and its real name', async () => {
    const page = await open()
    expect(asked()).toEqual([expect.objectContaining({ library: '', sort: 'name' }), expect.objectContaining({ library: '', sort: 'recent', limit: 5 })])
    const first = page.get('[data-skills-recent] [data-skill="a"]').text()
    expect(first).toContain('Skill a')
    expect(first).toContain('skill-a')
    expect(first).toContain('Web shop')
    expect(page.findAll('[data-library]').map(b => b.attributes('data-library'))).toEqual(['', 'project:p1', 'personal', 'everyone'])
  })

  it('takes from the hub how many are recent, not from the clock of the device', async () => {
    api.skillLibraries.mockResolvedValue({ ...LIBRARIES, recent: 1 })
    api.browseSkills.mockResolvedValue({ items: [row('a', { updatedAt: '2020-01-01T00:00:00Z' }), row('b')], total: 2, nextOffset: null })
    const page = await open()
    expect(page.findAll('[data-skills-recent] [data-skill]').map(r => r.attributes('data-skill'))).toEqual(['a'])
    await page.get('[data-library="everyone"]').trigger('click'); await flushPromises()
    expect(page.find('[data-skills-recent]').exists()).toBe(false)
    expect(page.find('[data-skills-all]').exists()).toBe(true)
  })

  it('searches all libraries after a pause, and promises no more than words without search by meaning', async () => {
    const page = await open()
    vi.useFakeTimers()
    const field = page.get('[data-skills-search]')
    expect(field.attributes('placeholder')).toBe('Search for words')
    api.browseSkills.mockClear()
    await field.setValue('inv'); await field.setValue('invoice ')
    vi.advanceTimersByTime(300); vi.useRealTimers(); await flushPromises()
    expect(asked()).toEqual([expect.objectContaining({ library: '', q: 'invoice' })])
    expect(page.get('[data-skills-hits]').text()).toContain('2 skills for “invoice”')
  })

  it('asks for a description where the search understands one', async () => {
    api.skillLibraries.mockResolvedValue({ ...LIBRARIES, searchByMeaning: true })
    expect((await open()).get('[data-skills-search]').attributes('placeholder')).toBe('Describe what you need')
  })

  it('offers all libraries when one has no hit', async () => {
    const page = await open()
    await page.get('[data-library="project:p1"]').trigger('click'); await flushPromises()
    api.browseSkills.mockImplementation(async q => q.library ? { items: [], total: 0, nextOffset: null } : { items: [row('b')], total: 1, nextOffset: null })
    vi.useFakeTimers(); await page.get('[data-skills-search]').setValue('x'); vi.advanceTimersByTime(300); vi.useRealTimers(); await flushPromises()
    expect(page.get('[data-skills-none]').text()).toContain('in Web shop')
    await page.get('[data-skills-search-all]').trigger('click'); await flushPromises()
    expect(page.find('[data-skills-hits] [data-skill="b"]').exists()).toBe(true)
  })

  it('does not let a slow answer replace a newer one', async () => {
    const page = await open()
    let slow
    api.browseSkills.mockImplementation(q => q.library === 'personal' ? new Promise(ok => { slow = ok }) : Promise.resolve({ items: [row('new')], total: 1, nextOffset: null }))
    await page.get('[data-library="personal"]').trigger('click')
    await page.get('[data-library="project:p1"]').trigger('click'); await flushPromises()
    slow({ items: [row('old')], total: 1, nextOffset: null }); await flushPromises()
    expect(page.find('[data-skill="new"]').exists()).toBe(true)
    expect(page.find('[data-skill="old"]').exists()).toBe(false)
  })

  it('adds the next page without showing a skill twice', async () => {
    api.browseSkills.mockImplementation(async q => q.sort === 'recent' ? { items: [], total: 3, nextOffset: null }
      : q.offset ? { items: [row('b'), row('c')], total: 3, nextOffset: null } : { items: [row('a'), row('b')], total: 3, nextOffset: 2 })
    const page = await open()
    await page.get('[data-skills-more]').trigger('click'); await flushPromises()
    expect(page.findAll('[data-skills-all] [data-skill]').map(r => r.attributes('data-skill'))).toEqual(['a', 'b', 'c'])
    expect(page.find('[data-skills-more]').exists()).toBe(false)
  })

  it('does not add a page of the old list while another library is loading', async () => {
    let personal, old
    api.browseSkills.mockImplementation(q => q.offset ? new Promise(ok => { old = ok })
      : q.library === 'personal' ? new Promise(ok => { const more = personal; personal = value => { more?.(value); ok(value) } })
        : Promise.resolve({ items: q.sort === 'name' ? [row('a')] : [], total: 2, nextOffset: 1 }))
    const page = await open()
    await page.get('[data-library="personal"]').trigger('click')
    await page.get('[data-skills-more]').trigger('click')
    expect(page.get('[data-skills-more]').attributes('disabled')).toBeDefined()
    personal({ items: [row('p')], total: 1, nextOffset: null }); await flushPromises()
    old?.({ items: [row('from-all')], total: 2, nextOffset: null }); await flushPromises()
    expect(page.findAll('[data-skills-all] [data-skill]').map(r => r.attributes('data-skill'))).toEqual(['p'])
  })

  it('tells an empty library from one that could not be loaded, and tries again', async () => {
    api.browseSkills.mockResolvedValue({ items: [], total: 0, nextOffset: null })
    const page = await open()
    expect(page.get('[data-skills-empty]').text()).toContain('Nothing learned yet')
    api.browseSkills.mockRejectedValueOnce(new Error('offline'))
    await page.get('[data-library="personal"]').trigger('click'); await flushPromises()
    expect(page.get('[data-skills-error]').text()).toContain('could not be loaded')
    await page.get('[data-skills-error] button').trigger('click'); await flushPromises()
    expect(page.find('[data-skills-error]').exists()).toBe(false)
  })

  it('shows what a session saved and what it can use', async () => {
    const page = await open('/skills?session=s1')
    expect(asked().every(q => q.session === 's1' && !q.library)).toBe(true)
    expect(page.get('[data-skills-session]').text()).toContain('can use 2 skills and saved 1 itself')
    expect(page.find('[data-skills-saved]').exists()).toBe(true)
    await page.get('[data-skills-session] button').trigger('click'); await flushPromises()
    expect(location.pathname + location.search).toBe('/skills')
    expect(page.find('[data-skills-recent]').exists()).toBe(true)
  })

  it('leads to the form for a new skill', async () => {
    await (await open()).get('[data-skills-add]').trigger('click')
    expect(openSettings).toHaveBeenCalledWith('skills')
  })

  it('leads from an open skill to the form of that skill', async () => {
    await (await open('/skills/a')).get('[data-skill-settings]').trigger('click')
    expect(openSettings).toHaveBeenCalledWith('skills', 'a')
  })

  it('explains skills on a phone only the first time', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true })
    expect((await open()).find('[data-skills-explained]').exists()).toBe(true)
    wrapper.unmount()
    expect((await open()).find('[data-skills-explained]').exists()).toBe(false)
    vi.restoreAllMocks()
  })
})

describe('an open skill', () => {
  it('has an address, and going back keeps the list and the focus', async () => {
    const page = await open()
    await page.get('[data-skills-all] [data-skill="b"]').trigger('click'); await flushPromises()
    expect(location.pathname).toBe('/skills/b')
    expect(api.skill).toHaveBeenCalledWith('b')
    const before = api.browseSkills.mock.calls.length
    await page.get('[data-skill-back]').trigger('click'); await flushPromises()
    expect(location.pathname).toBe('/skills')
    expect(api.browseSkills.mock.calls.length).toBe(before)
    expect(document.activeElement.getAttribute('data-skill')).toBe('b')
  })

  it('keeps foreign text inert in the guide, a file, and the comparison', async () => {
    api.skill.mockResolvedValue(full(3, ALL_MARKDOWN_PAYLOADS, { name: 'a', description: '<img src=x onerror=alert(1)>', files: [{ path: 'notes.md', content: ALL_MARKDOWN_PAYLOADS }, { path: 'run.sh', content: '<script>alert(1)</script>' }] }))
    api.skillVersions.mockResolvedValue([{ version: 3, comment: '<b>x</b>', createdAt: now, savedBy: { kind: 'session', name: '<i>y</i>' } }, { version: 2, comment: '', createdAt: now, savedBy: { kind: 'you' } }])
    const page = await open('/skills/a')
    expect(page.get('[data-skill-text]').text()).toContain('<script>')
    assertInert(page.get('[data-skill-reader]').element)
    for (const path of ['notes.md', 'run.sh']) { await page.get(`[data-skill-file="${path}"]`).trigger('click'); assertInert(page.get('[data-skill-reader]').element) }
    expect(page.get('[data-skill-text]').text()).toBe('<script>alert(1)</script>')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    expect(page.get('[data-skill-why]').text()).toBe('Why: <b>x</b>')
    assertInert(page.get('[data-skill-reader]').element)
  })

  it('compares a version with the one before it, or with another', async () => {
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    const text = () => page.get('[data-skill-change]').text()
    expect(text()).toContain('# two'); expect(text()).toContain('# three')
    await page.get('[data-skill-against]').setValue('1'); await flushPromises()
    expect(text()).toContain('# one'); expect(text()).not.toContain('# two')
    await page.get('[data-skill-version="1"]').trigger('click'); await flushPromises()
    expect(page.text()).toContain('There is no earlier version')
  })

  it('never compares with the text of the skill that was open before', async () => {
    api.skill.mockImplementation(async id => full(3, `# ${id} newest`, { id, name: id }))
    let late
    api.skillVersion.mockImplementation((id, version) => id === 'a' ? new Promise(ok => { late = ok }) : Promise.resolve(full(version, `# ${id} earlier`)))
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    history.pushState({}, '', '/skills/b'); window.dispatchEvent(new PopStateEvent('popstate')); await flushPromises()
    late(full(2, '# a earlier')); await flushPromises()
    expect(page.get('[data-skill-read]').attributes('aria-pressed')).toBe('true')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    const text = page.get('[data-skill-change]').text()
    expect(text).toContain('# b earlier'); expect(text).toContain('# b newest'); expect(text).not.toContain('# a')
  })

  it('draws a very large comparison in parts', async () => {
    api.skill.mockResolvedValue(full(3, Array.from({ length: 2500 }, (_, i) => `n${i}`).join('\n')))
    api.skillVersion.mockResolvedValue(full(2, ''))
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    expect(page.findAll('.line')).toHaveLength(1000)
    await page.get('[data-skill-more-rows]').trigger('click')
    expect(page.findAll('.line')).toHaveLength(2000)
  })

  it('restores an older version after a question, and only for the owner', async () => {
    api.restoreSkillVersion.mockResolvedValue({ version: 4 })
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    expect(page.find('[data-skill-restore]').exists()).toBe(false)
    await page.get('[data-skill-version="1"]').trigger('click')
    await page.get('[data-skill-restore]').trigger('click')
    expect(api.restoreSkillVersion).not.toHaveBeenCalled()
    api.skill.mockResolvedValue(full(4, '# one'))
    await page.get('[data-skill-restore-yes]').trigger('click'); await flushPromises()
    expect(api.restoreSkillVersion).toHaveBeenCalledWith('a', 1)
    expect(api.skill).toHaveBeenCalledTimes(2)
    expect(page.get('[data-skill-restore-done]').text()).toBe('Version 1 was restored as version 4.')
    wrapper.unmount()

    api.skill.mockResolvedValue(full(3, '# three', { mine: false, owner: 'alice' }))
    const other = await open('/skills/a')
    await other.get('[data-skill-changes]').trigger('click'); await flushPromises()
    await other.get('[data-skill-version="1"]').trigger('click')
    expect(other.find('[data-skill-restore]').exists()).toBe(false)
    expect(other.find('[data-skill-settings]').exists()).toBe(false)
    expect(other.text()).toContain('shared by alice')
  })

  it('tells that a restore failed, whatever is open by then, and keeps the keyboard in place', async () => {
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    await page.get('[data-skill-version="1"]').trigger('click')
    const focused = name => expect(document.activeElement.hasAttribute(name)).toBe(true)
    await page.get('[data-skill-restore]').trigger('click'); await flushPromises(); focused('data-skill-restore-no')
    await page.get('[data-skill-restore-ask]').trigger('keydown', { key: 'Escape' }); await flushPromises(); focused('data-skill-restore')
    await page.get('[data-skill-restore]').trigger('click'); await flushPromises()
    await page.get('[data-skill-restore-no]').trigger('click'); await flushPromises(); focused('data-skill-restore')

    let fail
    api.restoreSkillVersion.mockReturnValue(new Promise((_, no) => { fail = no }))
    await page.get('[data-skill-restore]').trigger('click')
    await page.get('[data-skill-restore-yes]').trigger('click')
    expect(page.get('[data-skill-version="2"]').attributes('disabled')).toBeDefined()
    await page.get('[data-skill-read]').trigger('click')
    fail(Object.assign(new Error('The skill changed concurrently'), { status: 400 })); await flushPromises()
    expect(page.get('[data-skill-restore-error]').text()).toContain('Version 1 was not restored.')
  })

  it.each([
    ['the page could not be loaded after it', () => api.skill.mockRejectedValue(new Error('offline')), 'Version 1 was restored as version 4.', true],
    ['an agent saved once more', () => { api.skill.mockResolvedValue(full(5, '# five')); api.skillVersions.mockResolvedValue([5, 4, 3, 2, 1].map(version => ({ version, comment: '', createdAt: now, savedBy: { kind: 'you' } }))) }, 'Version 1 was restored as version 4.', false]
  ])('tells the right version when %s', async (_, then, words, failed) => {
    api.restoreSkillVersion.mockResolvedValue({ version: 4 })
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    await page.get('[data-skill-version="1"]').trigger('click'); await page.get('[data-skill-restore]').trigger('click')
    then()
    await page.get('[data-skill-restore-yes]').trigger('click'); await flushPromises()
    expect(page.get('[data-skill-restore-done]').text()).toBe(words)
    expect(page.find('[data-skill-error]').exists()).toBe(failed)
    expect(document.activeElement.closest(failed ? '[data-skill-error]' : '.versions')).toBeTruthy()
    expect(page.find('[data-skill-restore-error]').exists()).toBe(false)
  })

  it.each([['no connection', undefined], ['a broken answer', 502]])('does not claim to know how a restore ended after %s, and looks', async (_, status) => {
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    await page.get('[data-skill-version="1"]').trigger('click'); await page.get('[data-skill-restore]').trigger('click')
    api.restoreSkillVersion.mockRejectedValue(Object.assign(new Error('x'), { status }))
    const before = [api.skill.mock.calls.length, api.browseSkills.mock.calls.length]
    await page.get('[data-skill-restore-yes]').trigger('click'); await flushPromises()
    expect(page.get('[data-skill-restore-error]').text()).toBe('It is not known whether version 1 was restored. Look at the list of versions before you try again.')
    expect(page.get('[data-skill-restore-done]').text()).toBe('')
    expect(api.skill.mock.calls.length).toBe(before[0] + 1)
    expect(api.browseSkills.mock.calls.length).toBeGreaterThan(before[1])
    expect(document.activeElement.closest('.versions')).toBeTruthy()
  })

  it('refreshes the list also when the person has left before the restore was done', async () => {
    const page = await open('/skills/a')
    await page.get('[data-skill-changes]').trigger('click'); await flushPromises()
    await page.get('[data-skill-version="1"]').trigger('click')
    let done
    api.restoreSkillVersion.mockReturnValue(new Promise(ok => { done = ok }))
    await page.get('[data-skill-restore]').trigger('click'); await page.get('[data-skill-restore-yes]').trigger('click')
    await page.get('[data-skill-back]').trigger('click'); await flushPromises()
    const before = api.browseSkills.mock.calls.length
    done({}); await flushPromises()
    expect(api.browseSkills.mock.calls.length).toBeGreaterThan(before)
  })

  it('says so when it is gone', async () => {
    api.skill.mockRejectedValue(Object.assign(new Error('x'), { status: 404 }))
    expect((await open('/skills/zzz')).get('[data-skill-error]').text()).toContain('was deleted, or you can no longer open it')
  })
})
