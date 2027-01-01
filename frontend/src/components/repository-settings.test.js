// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ updateSession: vi.fn(), resumeSession: vi.fn(), applySessionResources: vi.fn(), rememberRepositorySettings: vi.fn() }))
const progress = vi.hoisted(() => ({ confirm: vi.fn(), saveBefore: vi.fn() }))
vi.mock('../api.js', () => ({ api }))
vi.mock('../lib/progress-warning.js', () => ({ useProgressWarnings: () => progress }))
import { toasts } from '../lib/toasts.js'
import RepositorySettings from './RepositorySettings.vue'
import RepositorySettingsNote from './RepositorySettingsNote.vue'
import { couldNotLeaveOut, fileList, repositoryKey, repositorySettingsState, usedByDefault, useRepositoryChoices } from '../lib/repository-settings.js'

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

it('waits for the stored choices for a short time, and asks again after a failure', async () => {
  vi.useFakeTimers()
  try {
    let answer
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(() => new Promise(resolve => { answer = resolve }))
    const { choices, read, ready } = useRepositoryChoices(load)
    await read()
    expect(choices.value).toEqual({})
    let done = false
    void ready(3000).then(() => { done = true })
    void read()
    await vi.advanceTimersByTimeAsync(2900)
    expect([done, load.mock.calls.length]).toEqual([false, 2])
    await vi.advanceTimersByTimeAsync(200)
    expect(done).toBe(true)
    answer({ 'a/b': false }); await vi.advanceTimersByTimeAsync(0)
    expect(choices.value).toEqual({ 'a/b': false })
    await ready(); read()
    expect(load).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers() }
})

it('is one box with one sentence', async () => {
  const wrapper = mount(RepositorySettings, { props: { modelValue: true, 'onUpdate:modelValue': value => wrapper.setProps({ modelValue: value }) } })
  expect(text(wrapper)).toBe('Use the repository’s agent settings — Its own MCP servers, hooks, plugins and skills start with the session; AGENTS.md and CLAUDE.md are always read.')
  await wrapper.get('input').setValue(false)
  expect(wrapper.props('modelValue')).toBe(false)
  await wrapper.setProps({ several: true, note: 'Applies from the next run.' })
  expect(text(wrapper)).toContain('are always read. Applies from the next run.')
  expect(text(wrapper)).toContain('Use the repositories’ agent settings — Their own')
})

describe('the note on the session page', () => {
  let wrapper
  const note = (more, menu = false) => (wrapper = mount(RepositorySettingsNote, { props: { session: session(more), menu } }))
  // What was left out is the person's choice: in the session's menu, not among its problems.
  const chosen = more => note({ repositorySettingsReport: report(['.mcp.json']), ...more }, true)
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
    expect(text(chosen({ repositorySettingsReport: report(['.mcp.json', '.claude/settings.json']) }))).toContain('agent settings left out .mcp.json, .claude/settings.json')
    const kept = text(note({ repositorySettingsReport: report(['.mcp.json'], ['.codex/config.toml']) }))
    expect(kept).toContain('Some agent settings are still used Kept because of local changes: .codex/config.toml Left out: .mcp.json')
    expect(fileList(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a, b, c, d, e and 2 more')
  })
  it('tells each place its own part', () => {
    const leftOut = { repositorySettingsReport: report(['.mcp.json']) }, kept = { repositorySettingsReport: report([], ['.mcp.json']) }, silent = { repositorySettingsUnanswered: true }
    const shown = (more, menu) => note(more, menu).find('[data-repository-settings-note]').exists()
    expect([leftOut, kept, silent].map(more => shown(more, false))).toEqual([false, true, true])
    expect([leftOut, kept, silent].map(more => shown(more, true))).toEqual([true, false, false])
  })
  it('says that the session did not confirm it, with a way on, and offers nothing', () => {
    const silent = note({ repositorySettingsUnanswered: true })
    const unknown = 'Repository’s agent settings may be in use This session did not confirm that they were left out. Its agent version may be too old. '
    expect(text(silent)).toBe(unknown + 'Restart the session to try again.')
    expect(text(note({ repositorySettingsUnanswered: true, outdatedImage: true }))).toBe(unknown + 'Update and restart the session.')
    expect(silent.find('button').exists()).toBe(false)
  })
  it('restarts a running session on the second click and remembers the choice', async () => {
    chosen()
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
    chosen()
    await wrapper.get('button').trigger('click'); await wrapper.get('button').trigger('click'); await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe('Saved, but not restarted: busy')
    expect(wrapper.emitted('restarted')).toEqual([[{ id: 's', repositorySettings: true }]])
  })
  it('does not announce a restart that the person declined', async () => {
    progress.saveBefore.mockResolvedValue(null)
    chosen()
    await wrapper.get('button').trigger('click'); await wrapper.get('button').trigger('click'); await flushPromises()
    expect(toasts.at(-1).text).toBe('Saved. The repository’s agent settings are used from the next start.')
    expect(wrapper.emitted('restarted')).toEqual([[{ id: 's', repositorySettings: true }]])
  })
  it('only saves it for a routine', async () => {
    chosen({ mode: 'Scheduled', phase: 'Scheduled' })
    expect(text(wrapper.get('button'))).toBe('Use them from the next start')
    await wrapper.get('button').trigger('click'); await flushPromises()
    expect(api.updateSession).toHaveBeenCalled()
    expect(api.applySessionResources).not.toHaveBeenCalled()
  })
})
