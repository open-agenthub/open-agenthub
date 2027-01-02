// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount, flushPromises } from '@vue/test-utils'
import { api } from '../api.js'
import HomeView from './HomeView.vue'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'
import { groupSessions, nestShared } from '../lib/projects.js'
import { needsYou } from '../lib/status.js'
import { detectAlerts } from '../lib/desktop-notify.js'

enableAutoUnmount(afterEach)
vi.mock('../api.js', () => ({ api: { sharedChats: vi.fn(async () => []), sharedProjects: vi.fn(async () => []), setSessionMessages: vi.fn(), setProjectMessages: vi.fn(), resetSessionMessages: vi.fn() }, config: { gitEnabled: false } }))

// #407/#410: what /api/sessions/shared returns for a parent shared with the viewer and the child
// its agent started — the child inherits the parent's role and names it as its parent.
const parent = { id: 'p', title: 'Release prep', phase: 'Running', mode: 'Interactive', accessRole: 'Collaborator', sharedBy: 'alice' }
const child = { id: 'c', title: 'Write changelog', phase: 'Running', mode: 'Autonomous', accessRole: 'Collaborator', sharedBy: 'alice', parentSessionId: 'p', inheritedFrom: 'p' }
const grandchild = { id: 'g', title: 'Check links', phase: 'Running', mode: 'Autonomous', accessRole: 'Collaborator', sharedBy: 'alice', parentSessionId: 'c', inheritedFrom: 'p' }
const own = { id: 'o', title: 'Mine', phase: 'Running', mode: 'Interactive', accessRole: 'Owner' }

describe('shared sessions in the list', () => {
  it('nests children under their parent, whatever order the API returned', () => {
    const nested = nestShared([grandchild, child, parent])
    expect(nested.map(s => [s.id, s.nestDepth, s.parentTitle || null])).toEqual([
      ['p', 0, null], ['c', 1, 'Release prep'], ['g', 2, 'Write changelog']
    ])
  })

  it('keeps a child whose parent the search filtered out at the top level', () => {
    expect(nestShared([child]).map(s => [s.id, s.nestDepth])).toEqual([['c', 0]])
  })

  it('lists sessions on a corrupt cycle once each', () => {
    const a = { id: 'a', title: 'A', parentSessionId: 'b' }
    const b = { id: 'b', title: 'B', parentSessionId: 'a' }
    expect(nestShared([a, b]).map(s => s.id).sort()).toEqual(['a', 'b'])
  })

  it('puts the whole tree in the sidebar group "Shared with me"', () => {
    const groups = groupSessions([], [own, grandchild, child, parent], '')
    const shared = groups.find(g => g.id === 'shared')
    expect(shared.projects[0].sessions.map(s => s.id)).toEqual(['p', 'c', 'g'])
    expect(groups.find(g => g.id === 'ungrouped').sessions.map(s => s.id)).toEqual(['o'])
  })

  it('marks role, owner and parent in the sidebar row, without owner actions', () => {
    const wrapper = mount(SessionList, { props: { sessions: nestShared([child, parent]) } })
    const row = wrapper.find('[data-session-row="c"]')
    expect(row.get('.meta').text()).toMatch(/^Collaborator · .* · by alice/)
    expect(row.find('[data-child-marker]').text()).toBe('· child of Release prep')
    expect(row.classes()).toContain('nested')
    expect(row.attributes('data-child-of')).toBe('p')
    expect(row.find('.acts').exists()).toBe(false)
    expect(wrapper.find('[data-session-row="p"]').classes()).not.toContain('nested')
  })

  it('shows the role next to a problem, and names the whole share to assistive technology', () => {
    const failed = { ...child, id: 'f', phase: 'Failed', failureReason: 'Clone failed', accessRole: 'Viewer', sharedBy: 'alice', sharedViaGroup: 'agenthub:a-group-with-a-very-long-name' }
    const row = mount(SessionList, { props: { sessions: [failed] } }).get('[data-session-row="f"]')
    expect(row.text()).toContain('Failed · open for details')
    expect(row.get('.meta').text()).toMatch(/^Viewer · On its own · by alice/)
    expect(row.get('[data-session-pick]').attributes('title')).toMatch(/Viewer, shared by alice via group .*a-group-with-a-very-long-name/)
  })

  // #630: a session shared with a group names the group and its source, and alerts once like any share.
  it('names the group a session was shared through, with its source', () => {
    const viaGroup = { id: 'v', title: 'Ops review', phase: 'Running', mode: 'Interactive', accessRole: 'Viewer', sharedBy: 'alice', sharedViaGroup: 'agenthub:ops' }
    const row = mount(SessionList, { props: { sessions: [viaGroup] } }).find('[data-session-row="v"]')
    expect(row.find('[data-shared-via-group]').text()).toBe('· via group ops · AgentHub')
    const page = mount(SessionsView, { props: { sessions: [viaGroup] } })
    expect(page.find('[data-shared-via-group]').text()).toBe('via group ops · AgentHub')
    expect(detectAlerts([own], [own, viaGroup])).toEqual([{ id: 'v', title: 'Ops review', kind: 'shared', by: 'alice' }])
    expect(detectAlerts([own, viaGroup], [own, viaGroup])).toEqual([])
  })

  it('nests and marks them on the Sessions page as well', () => {
    const wrapper = mount(SessionsView, { props: { sessions: [own, child, parent] } })
    const rows = wrapper.findAll('.row')
    const titles = rows.map(r => r.find('.row-title').text())
    expect(titles.slice(titles.indexOf('Release prep'), titles.indexOf('Release prep') + 2)).toEqual(['Release prep', 'Write changelog'])
    const childRow = rows.find(r => r.find('.row-title').text() === 'Write changelog')
    expect(childRow.classes()).toContain('nested')
    expect(childRow.find('[data-shared-role]').text()).toBe('Collaborator · by alice')
    expect(childRow.find('[data-child-marker]').text()).toBe('child of Release prep')
  })
})

describe('roles in counters and alerts', () => {
  const viewerAsking = { ...parent, id: 'v', accessRole: 'Viewer', questionOpen: true }
  const collaboratorAsking = { ...parent, id: 'k', questionPending: true }

  it('counts a question as waiting on you only when you can answer it', () => {
    expect(needsYou(viewerAsking)).toBe(false)
    expect(needsYou(collaboratorAsking)).toBe(true)
    const wrapper = mount(SessionsView, { props: { sessions: [viewerAsking, collaboratorAsking] } })
    expect(wrapper.find('.sub').text()).toBe('2 total · 2 running · 1 your turn')
  })

  it('still finds a viewer session under its status filter', async () => {
    const wrapper = mount(SessionsView, { props: { sessions: [viewerAsking, own] } })
    await wrapper.findAll('.chip.filter').find(c => c.text() === 'Question open').trigger('click')
    expect(wrapper.findAll('.row-title').map(t => t.text())).toEqual(['Release prep'])
  })

  it('alerts a viewer when the session ends, not when it asks', () => {
    const before = { ...viewerAsking, questionOpen: false }
    expect(detectAlerts([before], [viewerAsking])).toEqual([])
    expect(detectAlerts([before], [{ ...before, phase: 'Succeeded' }])).toEqual([{ id: 'v', title: 'Release prep', kind: 'finished' }])
    expect(detectAlerts([{ ...collaboratorAsking, questionPending: false }], [collaboratorAsking])).toHaveLength(1)
  })
})


describe('shared sessions on home', () => {
  it('keeps direct, inherited and project shares visible beyond the owned preview', async () => {
    const project = { ...parent, id: 'project', title: 'Project task', accessRole: 'Viewer', inheritedFromProjectId: 'project-id', questionOpen: true }
    const wrapper = mount(HomeView, { props: { sessions: [
      ...Array.from({ length: 8 }, (_, i) => ({ ...own, id: `own-${i}` })),
      { ...parent, questionPending: true }, child, project
    ] } })
    const rows = wrapper.findAll('[data-home-shared] .line')
    expect(rows.map(r => r.attributes('data-home-session'))).toEqual(['p', 'c', 'project'])
    expect(rows[0].text()).toContain('Collaborator · shared by alice')
    expect(rows[2].text()).toContain('Question open')
    expect(rows[2].text()).toContain('Viewer · shared by alice')
    // The collaborator's own turn is listed as theirs; the Viewer's open question blocks nobody here.
    expect(wrapper.find('.headline').text()).toBe('No questions right now')
    expect(wrapper.findAll('[data-inbox-item]')).toHaveLength(0)
    expect(wrapper.get('[data-inbox-section="yourTurn"]').text()).toContain('shared by alice')
    await rows[2].trigger('click')
    expect(wrapper.emitted('select')).toEqual([['project']])
    await wrapper.setProps({ sessions: [own] })
    expect(wrapper.find('[data-home-shared]').exists()).toBe(false)
  })
})

it('offers a message switch only to somebody who may write and refreshes after saving', async () => {
  api.sharedChats.mockResolvedValueOnce([{ chat: 'telegram', problem: 'unlinked' }, { chat: 'slack', problem: 'unconfirmed' }])
  const view = mount(HomeView, { props: { sessions: [{ ...parent, sendMessages: true }, child, own] } })
  await flushPromises()
  expect(view.findAll('[data-shared-chats]').map(l => l.text())).toEqual([expect.stringContaining('Link one in Settings'), expect.stringContaining('Slack: no messages, because your email address is not confirmed')])
  expect(view.findAll('[role=switch]')).toHaveLength(1)
  const control = view.get('[role=switch]')
  expect(control.attributes('aria-checked')).toBe('true')
  await control.trigger('click')
  expect(api.setSessionMessages).toHaveBeenCalledWith('p', false)
  expect(view.emitted('changed')).toHaveLength(1)
  expect(view.emitted('select')).toBeUndefined()
  api.setSessionMessages.mockRejectedValueOnce(new Error('Please retry'))
  await control.trigger('click')
  expect(view.get('[role=alert]').text()).toBe('Please retry')
  expect(control.attributes('aria-checked')).toBe('true')
})

it('switches messages on for a whole project, also one without a session', async () => {
  api.sharedProjects.mockResolvedValueOnce([{ id: 'shop', name: 'Shop', owner: 'alice', enabled: false }])
    .mockResolvedValueOnce([{ id: 'shop', name: 'Shop', owner: 'alice', enabled: true }])
  const view = mount(HomeView, { props: { sessions: [own] } })
  await flushPromises()
  const row = view.get('[data-shared-project=shop]')
  expect(row.text()).toContain('Questions and failures from all sessions in Shop')
  const control = row.get('[role=switch]')
  expect(control.attributes('aria-checked')).toBe('false')
  await control.trigger('click')
  await flushPromises()
  expect(api.setProjectMessages).toHaveBeenCalledWith('shop', true)
  expect(control.attributes('aria-checked')).toBe('true')
  expect(view.emitted('changed')).toHaveLength(1)
  api.setProjectMessages.mockRejectedValueOnce(new Error('Please retry'))
  await control.trigger('click')
  await flushPromises()
  expect(row.get('[role=alert]').text()).toBe('Please retry')
  expect(control.attributes('aria-checked')).toBe('true')
})

it('lets a session of a switched-on project send everything, nothing or what the project sends', async () => {
  api.setSessionMessages.mockClear()
  const view = mount(HomeView, { props: { sessions: [{ ...parent, sendMessages: true, messages: 'questions', projectMessages: true }] } })
  await flushPromises()
  expect(view.findAll('[role=switch]')).toHaveLength(0)
  const field = view.get('select')
  expect(field.element.value).toBe('questions')
  await field.setValue('all')
  await flushPromises()
  expect(api.setSessionMessages).toHaveBeenLastCalledWith('p', true)
  await view.setProps({ sessions: [{ ...parent, sendMessages: true, messages: 'all', projectMessages: true }] })
  expect(field.element.value).toBe('all')
  await field.setValue('questions')
  await flushPromises()
  expect(api.resetSessionMessages).toHaveBeenCalledWith('p')
  await view.setProps({ sessions: [{ ...parent, sendMessages: true, messages: 'questions', projectMessages: true }] })
  api.setSessionMessages.mockRejectedValueOnce(new Error('Please retry'))
  await field.setValue('none')
  await flushPromises()
  expect(view.get('[role=alert]').text()).toBe('Please retry')
  expect(field.element.value).toBe('questions')
})

it('saves the last of several quick choices', async () => {
  api.setSessionMessages.mockClear()
  const view = mount(HomeView, { props: { sessions: [{ ...parent, sendMessages: true, messages: 'questions', projectMessages: true }] } })
  await flushPromises()
  const field = view.get('select')
  let finish
  api.setSessionMessages.mockReturnValueOnce(new Promise(ok => { finish = ok }))
  await field.setValue('all')
  await field.setValue('none')
  expect(api.setSessionMessages).toHaveBeenCalledTimes(1)
  // The list may come between the two.
  await view.setProps({ sessions: [{ ...parent, sendMessages: true, messages: 'all', projectMessages: true }] })
  expect(field.element.value).toBe('none')
  finish()
  await flushPromises()
  expect(api.setSessionMessages).toHaveBeenLastCalledWith('p', false)
  expect(field.element.value).toBe('none')
  await view.setProps({ sessions: [{ ...parent, sendMessages: false, messages: 'none', projectMessages: true }] })
  expect(field.element.value).toBe('none')
})
