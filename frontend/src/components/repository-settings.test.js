// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ updateSession: vi.fn(), resumeSession: vi.fn(), applySessionResources: vi.fn(), rememberRepositorySettings: vi.fn() }))
const progress = vi.hoisted(() => ({ confirm: vi.fn(), saveBefore: vi.fn() }))
vi.mock('../api.js', () => ({ api }))
vi.mock('../lib/progress-warning.js', () => ({ useProgressWarnings: () => progress }))
import RepositorySettings from './RepositorySettings.vue'
import RepositorySettingsNote from './RepositorySettingsNote.vue'
import { couldNotLeaveOut, fileList, repositoryKey, repositorySettingsState, usedByDefault } from '../lib/repository-settings.js'

// Block elements follow each other without a space in the source.
const text = wrapper => wrapper.html().replace(/<!--.*?-->/gs, '').replace(/<\/(strong|span|button)>/g, ' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
const repo = { url: 'https://git.example.com/a/b.git' }
const session = more => ({ id: 's', phase: 'Running', mode: 'Interactive', repos: [repo], repositorySettings: false, ...more })
const report = (leftOut = [], present = [], own = []) => ({ leftOut, present, own })

describe('the value before somebody chooses', () => {
  it('has one name for the addresses of a repository, as the hub has', () => {
    for (const [url, key] of [
      ['https://Git.Example.com/Team/Repo.git', 'git.example.com/Team/Repo'], ['https://user:secret@git.example.com/Team/Repo/', 'git.example.com/Team/Repo'],
      ['git@git.example.com:Team/Repo.git', 'git.example.com/Team/Repo'], ['ssh://git@git.example.com/Team/Repo', 'git.example.com/Team/Repo'],
      ['https://git.example.com:8443/a/b?token=x#y', 'git.example.com:8443/a/b'], ['https://git.example.com', ''], ['nonsense', ''], [null, '']
    ]) expect(repositoryKey(url), String(url)).toBe(key)
  })
  it('uses them for a listed repository, leaves them out for any other, and the last choice wins', () => {
    const listed = { ...repo, providerId: 'p' }
    expect(usedByDefault([listed])).toBe(true)
    expect(usedByDefault([repo])).toBe(false)
    expect(usedByDefault([repo], {}, ['git.example.com/a/b'])).toBe(true)
    expect(usedByDefault([listed, { url: 'https://other.example.com/c/d' }])).toBe(false)
    expect(usedByDefault([listed], { 'git.example.com/a/b': false })).toBe(false)
    expect(usedByDefault([repo], { 'git.example.com/a/b': true })).toBe(true)
  })
})

it('is one box with one sentence', async () => {
  const wrapper = mount(RepositorySettings, { props: { modelValue: true, 'onUpdate:modelValue': value => wrapper.setProps({ modelValue: value }) } })
  expect(text(wrapper)).toBe('Use the repository’s agent settings — Its own MCP servers, hooks, plugins and skills start with the session; AGENTS.md and CLAUDE.md are always read.')
  await wrapper.get('input').setValue(false)
  expect(wrapper.props('modelValue')).toBe(false)
  await wrapper.setProps({ several: true })
  expect(text(wrapper)).toContain('Use the repositories’ agent settings — Their own')
})

describe('the note on the session page', () => {
  let wrapper
  const note = more => (wrapper = mount(RepositorySettingsNote, { props: { session: session(more) } }))
  beforeEach(() => {
    vi.clearAllMocks()
    progress.confirm.mockResolvedValue(true)
    progress.saveBefore.mockImplementation((label, run) => run())
    api.updateSession.mockResolvedValue({ id: 's', repositorySettings: true })
    api.applySessionResources.mockResolvedValue({ id: 's', phase: 'Pending' })
    api.resumeSession.mockResolvedValue({ id: 's', phase: 'Pending' })
    api.rememberRepositorySettings.mockResolvedValue()
  })
  afterEach(() => wrapper?.unmount())

  it('says nothing when there is nothing to say', () => {
    for (const more of [{}, { repositorySettingsReport: report() }, { repositorySettings: true, repositorySettingsReport: report(['.mcp.json']) },
      { repositorySettings: null, repositorySettingsUnanswered: true }]) {
      expect(repositorySettingsState(session(more))).toBeNull()
      expect(note(more).find('[data-repository-settings-note]').exists()).toBe(false)
    }
  })
  it('names what was left out and what is still used', () => {
    expect(text(note({ repositorySettingsReport: report(['.mcp.json', '.claude/settings.json']) }))).toContain('agent settings left out Left out: .mcp.json, .claude/settings.json')
    const kept = text(note({ repositorySettingsReport: report(['.mcp.json'], ['.codex/config.toml']) }))
    expect(kept).toContain('Some agent settings are still used Kept because of local changes: .codex/config.toml Left out: .mcp.json')
    expect(fileList(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a, b, c, d, e and 2 more')
  })
  it('says in one sentence that the image does not know the choice, and offers nothing', () => {
    const silent = note({ repositorySettingsUnanswered: true })
    expect(text(silent)).toBe('Repository’s agent settings may be in use This session’s image does not support leaving them out.')
    expect(silent.find('button').exists()).toBe(false)
  })
  it('restarts a running session on the second click and remembers the choice', async () => {
    note({ repositorySettingsReport: report(['.mcp.json']) })
    await wrapper.get('button').trigger('click')
    expect(api.updateSession).not.toHaveBeenCalled()
    wrapper.vm.disarm(); await wrapper.vm.$nextTick()
    expect(text(wrapper.get('button'))).toBe('Use them and restart')
    await wrapper.get('button').trigger('click'); await wrapper.get('button').trigger('click'); await flushPromises()
    expect(api.updateSession).toHaveBeenCalledWith('s', { repositorySettings: true })
    expect(api.applySessionResources).toHaveBeenCalledWith('s')
    expect(api.rememberRepositorySettings).toHaveBeenCalledWith([repo.url], true)
    expect(wrapper.emitted('restarted')).toEqual([[{ id: 's', phase: 'Pending' }]])
  })
  it('starts a session again that could not leave them out, with one click', async () => {
    const failureReason = 'The session did not start, because the agent settings of the repository could not be left out. Start it again, or …'
    note({ phase: 'Failed', failureReason })
    await wrapper.get('button').trigger('click'); await flushPromises()
    expect(api.updateSession).toHaveBeenCalledWith('s', { repositorySettings: true })
    expect(api.resumeSession).toHaveBeenCalledWith('s')
    expect(couldNotLeaveOut(session({ failureReason: 'Codex exited with code 1' }))).toBe(false)
    expect(couldNotLeaveOut(session({ failureReason, repositorySettings: true }))).toBe(false)
  })
  it('keeps the saved choice when the restart is refused, and says so', async () => {
    api.applySessionResources.mockRejectedValue(new Error('busy'))
    note({ repositorySettingsReport: report(['.mcp.json']) })
    await wrapper.get('button').trigger('click'); await wrapper.get('button').trigger('click'); await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe('Saved, but not restarted: busy')
    expect(wrapper.emitted('restarted')).toEqual([[{ id: 's', repositorySettings: true }]])
  })
  it('only saves it for a routine', async () => {
    note({ mode: 'Scheduled', phase: 'Scheduled', repositorySettingsReport: report(['.mcp.json']) })
    expect(text(wrapper.get('button'))).toBe('Use them from the next start')
    await wrapper.get('button').trigger('click'); await flushPromises()
    expect(api.updateSession).toHaveBeenCalled()
    expect(api.applySessionResources).not.toHaveBeenCalled()
  })
})
