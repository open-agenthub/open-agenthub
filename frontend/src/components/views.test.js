// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import SessionsView from './SessionsView.vue'
import HomeView from './HomeView.vue'

enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  api: { usageSummary: vi.fn(), usageSessions: vi.fn(), getCredentialStatus: vi.fn().mockResolvedValue({}) },
  config: { gitEnabled: false }
}))
vi.mock('../api.js', () => ({ api: mocks.api, config: mocks.config }))

const sessions = [
  { id: 's1', title: 'Fix checkout', phase: 'Running', mode: 'Autonomous', agent: 'Codex', authMode: 'ApiKey', projectId: 'p1', repoUrl: 'https://x/shop/web.git' },
  { id: 's2', title: 'Nightly deps', phase: 'Running', mode: 'Interactive', questionPending: true, projectId: 'p1' },
  { id: 's3', title: 'Docs pass', phase: 'Paused', mode: 'Interactive', canResume: true },
  { id: 's4', title: 'From a friend', phase: 'Running', mode: 'Interactive', accessRole: 'Viewer', sharedBy: 'jonas' },
  { id: 's5', title: 'Cursor refactor', phase: 'Running', mode: 'Autonomous', agent: 'Cursor', authMode: 'Subscription', projectId: 'p1' }
]
const projects = [{ id: 'p1', name: 'Checkout revamp', sortOrder: 0 }]

describe('SessionsView', () => {
  it('groups sessions by project with shared and ungrouped buckets', () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    const names = wrapper.findAll('.group-name').map(n => n.text())
    expect(names).toContain('Checkout revamp')
    expect(names).toContain('Shared with me')
    expect(names).toContain('No project')
  })

  it('filters by display status including Waiting', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    const waitingChip = wrapper.findAll('.chip.filter').find(c => c.text() === 'Waiting')
    await waitingChip.trigger('click')
    expect(wrapper.findAll('.row-title').map(t => t.text())).toEqual(['Nightly deps'])
  })

  it('regroups by status', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    const statusChip = wrapper.findAll('.group-by .chip').find(c => c.text() === 'Status')
    await statusChip.trigger('click')
    const names = wrapper.findAll('.group-name').map(n => n.text())
    expect(names).toContain('Running')
    expect(names).toContain('Waiting')
    expect(names).toContain('Paused')
  })

  it('emits select and duplicate; hides manage actions on shared sessions', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    await wrapper.findAll('.row')[0].trigger('click')
    expect(wrapper.emitted('select')[0]).toEqual(['s1'])
    await wrapper.find('[data-row-duplicate]').trigger('click')
    expect(wrapper.emitted('duplicate')[0]).toEqual(['s1'])
    const sharedRow = wrapper.findAll('.row').find(r => r.text().includes('From a friend'))
    expect(sharedRow.find('.row-actions').exists()).toBe(false)
  })

  it('opens every row with a real button, a Viewer\'s too, and selects once per click', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    const buttons = wrapper.findAll('[data-session-open]')
    expect(buttons).toHaveLength(sessions.length)
    expect(buttons.every(b => b.element.tagName === 'BUTTON' && !b.attributes('tabindex'))).toBe(true)
    await wrapper.get('[data-session-item="s4"] [data-session-open]').trigger('click')
    expect(wrapper.emitted('select')).toEqual([['s4']])
  })

  it('keeps the row menu from opening the session', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    await wrapper.get('[data-session-item="s1"] [data-row-menu] button').trigger('click')
    await wrapper.get('[data-session-item="s1"] [data-row-delete]').trigger('click')
    expect(wrapper.emitted('remove')).toEqual([['s1']])
    expect(wrapper.emitted('select')).toBeUndefined()
  })

  it('names an active search and clears it from the list', async () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects, query: 'docs' } })
    expect(wrapper.get('[data-query-clear]').text()).toContain('Search: “docs”')
    await wrapper.get('[data-query-clear]').trigger('click')
    expect(wrapper.emitted('clear-query')).toHaveLength(1)
    await wrapper.setProps({ query: '' })
    expect(wrapper.find('[data-query-clear]').exists()).toBe(false)
  })

  it('keeps "New routine" once there are routines', async () => {
    const routine = { id: 'r', title: 'Monday report', phase: 'Scheduled', mode: 'Scheduled', schedule: '0 7 * * 1', timeZone: 'Etc/UTC', nextRunAt: '2026-01-05T07:00:00Z' }
    const wrapper = mount(SessionsView, { props: { sessions: [...sessions, routine], projects, routines: true } })
    expect(wrapper.findAll('[data-session-item]')).toHaveLength(1)
    expect(wrapper.get('.row-repo').text()).toMatch(/^Next run /)
    await wrapper.get('[data-new-routine]').trigger('click')
    expect(wrapper.emitted('new')).toHaveLength(1)
  })

  it('applies the search query', () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects, query: 'docs' } })
    expect(wrapper.findAll('.row-title').map(t => t.text())).toEqual(['Docs pass'])
  })

  it('labels agent and billing on every session row', () => {
    const wrapper = mount(SessionsView, { props: { sessions, projects } })
    const row = wrapper.findAll('.row').find(item => item.text().includes('Fix checkout'))
    expect(row.text()).toContain('Codex')
    expect(row.text()).toContain('API key')
    const cursorRow = wrapper.findAll('.row').find(item => item.text().includes('Cursor refactor'))
    expect(cursorRow.text()).toContain('Cursor')
    expect(cursorRow.text()).toContain('Subscription')
  })
})

describe('HomeView', () => {
  const now = Date.now(), ago = hours => new Date(now - hours * 3_600_000).toISOString()
  const base = { mode: 'Interactive', agent: 'Claude', accessRole: 'Owner', projectId: 'p1' }
  const list = [
    { ...base, id: 'run', title: 'Runs', phase: 'Running', lastActivityAt: ago(0.1) },
    { ...base, id: 'turn', title: 'Replied', phase: 'Running', questionPending: true, lastActivityAt: ago(1) },
    { ...base, id: 'done', title: 'Finished', phase: 'Succeeded', lastActivityAt: ago(0.2) },
    { ...base, id: 'broke', title: 'Broke today', phase: 'Failed', failureReason: 'Clone failed', lastActivityAt: ago(0.3) },
    { ...base, id: 'old', title: 'Broke long ago', phase: 'Failed', lastActivityAt: ago(24 * 20) },
    { ...base, id: 'oldDone', title: 'Finished long ago', phase: 'Succeeded', lastActivityAt: ago(24 * 20) }
  ]
  const home = (sessions = list, needsYou = { decisions: [], approvals: [] }) => mount(HomeView, { props: { sessions, needsYou, projects: [{ id: 'p1', name: 'Shop' }] } })
  const ids = (wrapper, key) => wrapper.findAll(`[data-inbox-section="${key}"] [data-home-session]`).map(row => row.attributes('data-home-session'))

  it('puts every session where it belongs: running, my turn, ended', async () => {
    const wrapper = home()
    expect(wrapper.get('.headline').text()).toBe('No questions right now')
    expect(ids(wrapper, 'running')).toEqual(['run'])
    expect(ids(wrapper, 'yourTurn')).toEqual(['turn'])
    expect(ids(wrapper, 'finished')).toEqual(['done', 'broke'])
    expect(wrapper.get('[data-home-session="broke"]').text()).toContain('Clone failed')
    expect(wrapper.get('[data-home-session="run"]').text()).toContain('Shop')
    // Running is not proof of work, and the time is somebody's last use.
    expect(wrapper.text()).not.toMatch(/working|active/i)
    expect(wrapper.get('[data-home-session="run"]').text()).toContain('Last used 6 min ago')
    await wrapper.get('[data-home-session="turn"] button').trigger('click')
    expect(wrapper.emitted('select')).toEqual([['turn']])
  })

  it('counts agents with a question, not failures or finished turns, and does not list them twice', () => {
    const wrapper = home(list, { decisions: [{ id: 'd', sessionId: 'run', question: 'Which?', options: [], canAnswer: true }], approvals: [] })
    expect(wrapper.get('.headline').text()).toBe('One agent needs an answer')
    expect(ids(wrapper, 'running')).toEqual([])
    expect(home([{ ...base, id: 'x', title: 'X', phase: 'Paused' }]).get('.headline').text()).toBe('No questions right now')
    expect(home([]).get('.headline').text()).toBe('Give an agent a task')
  })

  const failed = (id, extra = {}) => ({ id, title: 'Session', phase: 'Failed', failureReason: 'Clone failed', lastActivityAt: '2026-01-02T10:00:00Z', createdAt: '2026-01-01T10:00:00Z', ...extra })
  const homeWith = sessions => mount(HomeView, { props: { sessions, projects: [{ id: 'p1', name: 'Web shop' }] }, attachTo: document.body })

  it('deletes exactly the old failures it showed, told apart by project and time (#789 review)', async () => {
    const wrapper = homeWith([failed('a', { projectId: 'p1' }), failed('b')])
    await wrapper.get('[data-old-failures-remove]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-old-failures-cancel]').element)
    expect(wrapper.findAll('[data-review]').map(li => li.attributes('data-review')).sort()).toEqual(['a', 'b'])
    expect(wrapper.get('[data-review="a"]').text()).toContain('Web shop')
    // A poll brings a third: it was never on screen, so nothing is deleted until it was looked at.
    await wrapper.setProps({ sessions: [failed('a', { projectId: 'p1' }), failed('b'), failed('c')] })
    expect(wrapper.findAll('[data-review]')).toHaveLength(2)
    expect(wrapper.get('[data-old-failures-confirm-yes]').element.disabled).toBe(true)
    await wrapper.get('[data-old-failures-again]').trigger('click')
    expect(wrapper.findAll('[data-review]')).toHaveLength(3)
    await wrapper.get('[data-old-failures-confirm-yes]').trigger('click')
    expect(wrapper.emitted('remove-many')).toHaveLength(1)
    expect(wrapper.emitted('remove-many')[0][0].sort()).toEqual(['a', 'b', 'c'])
    wrapper.unmount()
  })

  it('does not delete a session that was started again after the review', async () => {
    const wrapper = homeWith([failed('a'), failed('b')])
    await wrapper.get('[data-old-failures-remove]').trigger('click')
    await wrapper.setProps({ sessions: [failed('a'), failed('b', { phase: 'Running' })] })
    await wrapper.get('[data-old-failures-confirm-yes]').trigger('click')
    expect(wrapper.emitted('remove-many')).toBeUndefined()
    wrapper.unmount()
  })

  it('closes the question with Escape or Hide and gives the focus back', async () => {
    const wrapper = homeWith([failed('a')])
    const remove = wrapper.get('[data-old-failures-remove]')
    await remove.trigger('click')
    await flushPromises()
    await wrapper.get('[data-old-failures-cancel]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-old-failures-confirm]').exists()).toBe(false)
    expect(document.activeElement).toBe(remove.element)
    await wrapper.get('[data-old-failures-show]').trigger('click')
    await remove.trigger('click')
    await wrapper.get('[data-old-failures-show]').trigger('click')
    expect(wrapper.find('[data-old-failures-confirm]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens a long list in place and leads to the paused ones', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, title: `Run ${i}`, phase: 'Running', mode: 'Interactive' }))
    const wrapper = homeWith([...many, { id: 'q', title: 'Resting', phase: 'Paused' }])
    const rows = () => wrapper.findAll('[data-inbox-section="running"] [data-home-session]').length
    expect(rows()).toBe(6)
    await wrapper.get('[data-more="running"]').trigger('click')
    expect(rows()).toBe(8)
    expect(wrapper.get('[data-more="running"]').text()).toBe('Show fewer')
    await wrapper.get('[data-inbox-paused]').trigger('click')
    expect(wrapper.emitted('sessions')).toEqual([['Paused']])
    wrapper.unmount()
  })

  it('says why a session failed in full, and "Requested" for one that has not started', () => {
    const wrapper = homeWith([failed('a', { lastActivityAt: new Date().toISOString(), failureReason: 'The pod failed with a long reason' }),
      { id: 'n', title: 'New', phase: 'Pending', mode: 'Interactive', lastActivityAt: new Date().toISOString() }])
    expect(wrapper.get('[data-failure-reason]').text()).toBe('The pod failed with a long reason')
    expect(wrapper.get('[data-inbox-section="running"]').text()).toContain('Requested just now')
    wrapper.unmount()
  })
})

import SessionSearch from './SessionSearch.vue'

describe('SessionSearch', () => {
  const list = [
    { id: 'a', title: 'Alpha task', phase: 'Running' },
    { id: 'b', title: 'Beta task', phase: 'Paused' },
    { id: 'c', title: 'Gamma other', phase: 'Running' }
  ]

  it('shows matching sessions in a dropdown', async () => {
    const wrapper = mount(SessionSearch, { props: { sessions: list, modelValue: 'task', 'onUpdate:modelValue': v => wrapper.setProps({ modelValue: v }) } })
    await wrapper.get('input').trigger('focus')
    expect(wrapper.findAll('[data-search-result]')).toHaveLength(2)
  })

  it('navigates with arrow keys and opens the highlighted session on Enter', async () => {
    const wrapper = mount(SessionSearch, { props: { sessions: list, modelValue: 'task', 'onUpdate:modelValue': v => wrapper.setProps({ modelValue: v }) } })
    const input = wrapper.get('input')
    await input.trigger('focus')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(wrapper.findAll('[data-search-result]')[1].classes()).toContain('hl')
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('select')[0]).toEqual(['b'])
  })

  it('wraps the highlight and supports ArrowUp', async () => {
    const wrapper = mount(SessionSearch, { props: { sessions: list, modelValue: 'task', 'onUpdate:modelValue': v => wrapper.setProps({ modelValue: v }) } })
    const input = wrapper.get('input')
    await input.trigger('focus')
    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(wrapper.findAll('[data-search-result]')[1].classes()).toContain('hl')
  })

  it('selects on click', async () => {
    const wrapper = mount(SessionSearch, { props: { sessions: list, modelValue: 'gamma' } })
    await wrapper.get('input').trigger('focus')
    await wrapper.get('[data-search-result="c"]').trigger('mousedown')
    expect(wrapper.emitted('select')[0]).toEqual(['c'])
  })

  it('shows the title as its own first line and the details on a second line', async () => {
    const long = { id: 'd', title: 'Sales pipeline review for the quarterly planning round', phase: 'Running',
      agent: 'claude', authMode: 'subscription', sharedBy: 'alice', createdAt: '2026-12-01T09:30:00Z',
      repositoryUrls: ['https://git.example.com/a-very-long-group-name/a-very-long-repository-name-for-sales.git'] }
    const wrapper = mount(SessionSearch, { props: { sessions: [long], modelValue: 'sale' } })
    await wrapper.get('input').trigger('focus')
    const parts = wrapper.get('[data-search-result="d"] .r-text').element.children
    expect(parts[0].dataset.searchTitle).toBe('')
    expect(parts[0].textContent).toBe(long.title)
    const meta = parts[1].textContent
    expect(meta).toContain('shared by alice')
    expect(meta).toContain('a-very-long-repository-name-for-sales')
    expect(wrapper.get('[data-search-meta] time').attributes('datetime')).toBe(long.createdAt)
  })
})

import TerminalView from './TerminalView.vue'

describe('TerminalView session identity', () => {
  it('labels the selected agent and billing source in session detail', () => {
    const wrapper = mount(TerminalView, {
      props: { session: sessions[0] },
      global: { stubs: { TerminalPane: true, ShareSessionDialog: true } }
    })
    expect(wrapper.find('[data-session-info]').text()).toContain('Codex')
    expect(wrapper.find('[data-session-info]').text()).toContain('API key')
  })

  it('labels Cursor agent and billing in session detail', () => {
    const wrapper = mount(TerminalView, {
      props: { session: sessions[4] },
      global: { stubs: { TerminalPane: true, ShareSessionDialog: true } }
    })
    expect(wrapper.find('[data-session-info]').text()).toContain('Cursor')
    expect(wrapper.find('[data-session-info]').text()).toContain('Subscription')
  })

  it('renders streaming sessions only in Workspace and drops legacy tabs', () => {
    const stubs = { TerminalPane: true, WorkspaceStream: true, ShareSessionDialog: true }
    const chat = mount(TerminalView, {
      props: { session: { id: 'c1', title: 'Chat', phase: 'Running', mode: 'Interactive', agent: 'Claude', uiMode: 'chat' } },
      global: { stubs }
    })
    expect(chat.findComponent({ name: 'WorkspaceStream' }).exists()).toBe(true)
    expect(chat.findComponent({ name: 'TerminalPane' }).exists()).toBe(false)
    expect(chat.findAll('.tabs button').map(b => b.text())).not.toContain('Transcript')

    const terminal = mount(TerminalView, { props: { session: sessions[0] }, global: { stubs } })
    expect(terminal.findComponent({ name: 'TerminalPane' }).exists()).toBe(true)
    expect(terminal.findComponent({ name: 'WorkspaceStream' }).exists()).toBe(false)
    // #113: the Workspace shows the saved conversation; there is no separate Transcript tab.
    expect(terminal.findAll('.tabs button').map(b => b.text())).not.toContain('Transcript')
  })

  // #495: a shared chat session must keep its chat transport. The terminal composer's keystrokes
  // never reach a piped CLI, so a Collaborator given it types into nothing.
  it('gives a shared streaming session the chat stream, writable by role', () => {
    const stubs = { TerminalPane: true, WorkspaceStream: true, WorkspaceComposer: true, ShareSessionDialog: true }
    const shared = role => mount(TerminalView, {
      props: { session: { id: 'c2', title: 'Chat', phase: 'Running', mode: 'Interactive', agent: 'Claude', uiMode: 'chat', accessRole: role, sharedBy: 'alice' } },
      global: { stubs }
    })
    for (const [role, readonly] of [['Collaborator', false], ['Viewer', true]]) {
      const view = shared(role)
      expect(view.findComponent({ name: 'WorkspaceStream' }).props('readonly')).toBe(readonly)
      expect(view.findComponent({ name: 'WorkspaceComposer' }).exists()).toBe(false)
      expect(view.findComponent({ name: 'TerminalPane' }).exists()).toBe(false)
    }
  })
})

import NewSessionDialog from './NewSessionDialog.vue'

describe('NewSessionDialog interface choice', () => {
  const mountDialog = () => mount(NewSessionDialog, {
    props: { embedded: true },
    global: { stubs: { RepoPicker: true, AgentDecisionCard: true } }
  })

  it('uses the saved preference as the initial selection', () => {
    localStorage.setItem('agenthub.preferredUi', 'terminal')
    const wrapper = mountDialog()
    expect(wrapper.get('[data-ui-mode-option][aria-pressed=true]').text()).toBe('Terminal')
    wrapper.unmount()
    localStorage.removeItem('agenthub.preferredUi')
  })

  it('keeps Workspace available across agents and creates every session on the PTY transport', async () => {
    mocks.api.createSession = vi.fn().mockResolvedValue({ id: 'new' })
    const wrapper = mountDialog()
    for (const agent of ['Claude', 'Codex', 'Cursor', 'OpenClaw']) {
      wrapper.findComponent({ name: 'AgentDecisionCard' }).vm.$emit('update:agent', agent)
      await flushPromises()
      await wrapper.find('[data-submit]').trigger('click')
      await flushPromises()
      expect(mocks.api.createSession.mock.lastCall[0].uiMode).toBe('terminal')
      expect(wrapper.get('[data-ui-mode-option][aria-pressed=true]').text()).toBe('Workspace')
    }
    wrapper.unmount()
  })

  it('offers Workspace/Terminal for all agents and execution modes', async () => {
    const wrapper = mountDialog()
    expect(wrapper.findAll('[data-ui-mode-option]').map(b => b.text())).toEqual(['Workspace', 'Terminal'])

    const autonomous = wrapper.findAll('[data-mode-option]').find(b => b.text() === 'Autonomous')
    await autonomous.trigger('click')
    expect(wrapper.findAll('[data-ui-mode-option]')).toHaveLength(2)
  })

  it('never creates a headless chat session, whichever surface is preferred (#114)', async () => {
    mocks.api.createSession = vi.fn().mockResolvedValue({ id: 'new' })
    const wrapper = mountDialog()
    const chatChip = wrapper.findAll('[data-ui-mode-option]').find(b => b.text() === 'Workspace')
    await chatChip.trigger('click')
    await wrapper.find('[data-submit]').trigger('click')
    await flushPromises()
    expect(mocks.api.createSession.mock.calls[0][0].uiMode).toBe('terminal')

    await chatChip.trigger('click')
    const autonomous = wrapper.findAll('[data-mode-option]').find(b => b.text() === 'Autonomous')
    await autonomous.trigger('click')
    const interactive = wrapper.findAll('[data-mode-option]').find(b => b.text() === 'Interactive')
    await interactive.trigger('click')
    await wrapper.find('[data-submit]').trigger('click')
    await flushPromises()
    expect(mocks.api.createSession.mock.calls[1][0].uiMode).toBe('terminal')
    expect(wrapper.emitted('created')[1][1]).toBe('workspace')
  })
})

import CredentialsDialog from './CredentialsDialog.vue'

describe('CredentialsDialog git hint', () => {
  it('points at account connect when git OAuth is configured', () => {
    mocks.config.gitEnabled = true
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    expect(wrapper.find('[data-git-hint="connect"]').exists()).toBe(true)
    wrapper.get('[data-git-hint="connect"] button').trigger('click')
    expect(wrapper.emitted('accounts')).toBeTruthy()
  })

  it('explains the Helm values when git OAuth is not configured', () => {
    mocks.config.gitEnabled = false
    const wrapper = mount(CredentialsDialog, { props: { embedded: true } })
    expect(wrapper.find('[data-git-hint="helm"]').text()).toContain('git.providers')
  })
})
