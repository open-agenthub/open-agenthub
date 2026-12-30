// @vitest-environment happy-dom
// The "Needs you" inbox (#613): decision requests, tool approvals, CLI questions, failures and
// waiting agents of every session in one list, each answerable where it is listed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import NeedsYouInbox from './NeedsYouInbox.vue'
import { age, inboxItems, inboxKey } from '../lib/needs-you.js'

const mocks = vi.hoisted(() => ({
  api: {
    answerDecision: vi.fn().mockResolvedValue({}),
    decidePermission: vi.fn().mockResolvedValue({ decision: 'allow' })
  }
}))
vi.mock('../api.js', () => ({ api: mocks.api }))

const t = minutesAgo => new Date(Date.now() - minutesAgo * 60_000).toISOString()
const decision = (extra = {}) => ({
  id: 'd1', sessionId: 's1', sessionTitle: 'Deploy bot', question: 'Deploy now?', options: ['Deploy now', 'Wait'],
  allowText: true, context: 'Tests pass.\nMigration is irreversible.', urgency: 'normal', deadlineAt: null,
  createdAt: t(5), canAnswer: true, ...extra
})
const approval = (extra = {}) => ({
  id: 'p1', sessionId: 's2', sessionTitle: 'Infra bot', tool: 'Bash', descriptor: 'Bash command', summary: 'rm -rf build',
  createdAt: t(1), canAnswer: true, ...extra
})
const sessions = [
  { id: 's1', title: 'Deploy bot', phase: 'Running', questionPending: true },
  { id: 's2', title: 'Infra bot', phase: 'Running', questionPending: true },
  { id: 's3', title: 'Docs bot', phase: 'Running', questionOpen: true, questionTitle: 'Which tone?' },
  { id: 's4', title: 'Nightly', phase: 'Failed', failureReason: 'Clone failed' },
  { id: 's5', title: 'Quiet', phase: 'Running' },
  { id: 's6', title: 'Watched', phase: 'Running', questionOpen: true, accessRole: 'Viewer', sharedBy: 'bob' }
]

function mountInbox(data = { decisions: [decision()], approvals: [approval()] }) {
  return mount(NeedsYouInbox, { props: { sessions, needsYou: data }, attachTo: document.body })
}

afterEach(() => { document.body.innerHTML = ''; vi.clearAllMocks() })

describe('inboxItems', () => {
  it('merges the kinds, skips what a viewer cannot act on, and does not list a session twice', () => {
    const items = inboxItems({ sessions, decisions: [decision()], approvals: [approval()] })
    expect(items.map(i => i.key)).toEqual(['approval:p1', 'decision:d1', 'question:s3', 'failure:s4'])
  })

  it('puts urgent decisions first and the longest waiting next', () => {
    const items = inboxItems({ sessions: [], decisions: [
      decision({ id: 'old', createdAt: t(50) }), decision({ id: 'new', createdAt: t(1) }), decision({ id: 'hot', urgency: 'high', createdAt: t(0) })
    ] })
    expect(items.map(i => i.id)).toEqual(['hot', 'old', 'new'])
  })

  it('shows an agent waiting for a reply when no request explains why', () => {
    expect(inboxItems({ sessions: [{ id: 'x', title: 'X', questionPending: true }] }).map(i => i.kind)).toEqual(['waiting'])
  })

  it('formats ages', () => {
    const now = Date.parse('2026-12-17T10:00:00Z')
    expect(age('2026-12-17T09:59:30Z', now)).toBe('just now')
    expect(age('2026-12-17T09:45:00Z', now)).toBe('15 min')
    expect(age('2026-12-17T07:00:00Z', now)).toBe('3 h')
    expect(age('2026-12-14T10:00:00Z', now)).toBe('3 d')
  })

  it('maps keys only to actions the item allows', () => {
    const item = inboxItems({ decisions: [decision()] })[0]
    expect(inboxKey({ key: '2' }, item)).toEqual({ option: 1 })
    expect(inboxKey({ key: '3' }, item)).toBeNull()
    expect(inboxKey({ key: 'a' }, item)).toBeNull()
    expect(inboxKey({ key: '1' }, { ...item, canAnswer: false })).toBeNull()
    expect(inboxKey({ key: 'j' }, item)).toEqual({ move: 1 })
    expect(inboxKey({ key: '1', ctrlKey: true }, item)).toBeNull()
  })
})

describe('NeedsYouInbox', () => {
  it('shows a decision with its context and answers with an option', async () => {
    const wrapper = mountInbox()
    const card = wrapper.get('[data-inbox-item="decision:d1"]')
    expect(card.text()).toContain('Deploy now?')
    expect(card.get('.context').text()).toBe('Tests pass.\nMigration is irreversible.')
    await card.get('[data-decision-option="1"]').trigger('click')
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d1', { option: 1 })
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(wrapper.find('[data-inbox-item="decision:d1"]').exists()).toBe(false)
  })

  it('sends a typed answer', async () => {
    const wrapper = mountInbox({ decisions: [decision({ options: [] })], approvals: [] })
    await wrapper.get('[data-inbox-item="decision:d1"] [data-decision-text]').setValue('  use the EU region  ')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d1', { text: 'use the EU region' })
  })

  it('approves a tool call inline', async () => {
    const wrapper = mountInbox()
    const card = wrapper.get('[data-inbox-item="approval:p1"]')
    expect(card.text()).toContain('rm -rf build')
    await card.get('[data-inbox-deny]').trigger('click')
    await flushPromises()
    expect(mocks.api.decidePermission).toHaveBeenCalledWith('s2', 'p1', 'deny')
  })

  it('says so when someone else answered first, and drops the item', async () => {
    mocks.api.answerDecision.mockRejectedValueOnce(Object.assign(new Error('409'), { status: 409 }))
    const wrapper = mountInbox({ decisions: [decision(), decision({ id: 'd2', question: 'Second?' })], approvals: [] })
    await wrapper.get('[data-inbox-item="decision:d1"] [data-decision-option="0"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-inbox-item="decision:d1"]').exists()).toBe(false)
    expect(wrapper.emitted('changed')).toHaveLength(1)
  })

  it('shows a viewer the request without answer controls', () => {
    const wrapper = mountInbox({ decisions: [decision({ canAnswer: false })], approvals: [] })
    const card = wrapper.get('[data-inbox-item="decision:d1"]')
    expect(card.find('[data-decision-option]').exists()).toBe(false)
    expect(card.text()).toContain('the owner or a collaborator answers it')
  })

  it('does not answer a request that just arrived on the empty page with a key already on its way', async () => {
    const clock = vi.spyOn(Date, 'now'), start = Date.now()
    clock.mockReturnValue(start)
    const wrapper = mount(NeedsYouInbox, { props: { sessions: [], needsYou: { decisions: [], approvals: [] } }, attachTo: document.body })
    await wrapper.setProps({ needsYou: { decisions: [], approvals: [approval()] } })
    await flushPromises()
    const inbox = wrapper.get('[data-needs-you]')
    for (const key of ['a', 'A', 'd']) await inbox.trigger('keydown', { key })
    await flushPromises()
    expect(mocks.api.decidePermission).not.toHaveBeenCalled()
    clock.mockReturnValue(start + 1000)
    await inbox.trigger('keydown', { key: 'a' })
    await flushPromises()
    expect(mocks.api.decidePermission).toHaveBeenCalledTimes(1)
    clock.mockRestore()
  })

  it('is driven by the keyboard: move, choose an option, approve, open', async () => {
    const clock = vi.spyOn(Date, 'now')
    const start = Date.now()
    const wrapper = mountInbox()
    const inbox = wrapper.get('[data-needs-you]')
    // The approval is first: allow it with "a".
    await inbox.trigger('keydown', { key: 'a' })
    await flushPromises()
    expect(mocks.api.decidePermission).toHaveBeenCalledWith('s2', 'p1', 'allow')
    // The decision is selected next, but a second press right away was meant for the approval.
    await inbox.trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
    clock.mockReturnValue(start + 5000)
    await inbox.trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d1', { option: 0 })
    clock.mockReturnValue(start + 10000)
    await inbox.trigger('keydown', { key: 'o' })
    expect(wrapper.emitted('select')[0]).toEqual(['s3'])
    clock.mockRestore()
  })

  const two = () => ({ decisions: [decision(), decision({ id: 'd2', sessionId: 's5', question: 'Second?', createdAt: t(4) })], approvals: [] })
  it('leaves Enter, Space and the number keys to a focused button (#789 review)', async () => {
    const wrapper = mountInbox(two())
    const button = wrapper.get('[data-inbox-item="decision:d2"] [data-decision-option="1"]')
    button.element.focus()
    for (const key of ['Enter', ' ', 'o', 'j']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      button.element.dispatchEvent(event)
      expect(event.defaultPrevented, key).toBe(false)
    }
    await flushPromises()
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
  })

  it('takes a number key on a focused option for that card, not the selected one (#795)', async () => {
    const wrapper = mountInbox(two())
    await flushPromises()
    const button = wrapper.get('[data-inbox-item="decision:d2"] [data-decision-option="0"]')
    button.element.focus()
    await button.trigger('keydown', { key: '2' })
    await flushPromises()
    expect(mocks.api.answerDecision.mock.calls).toEqual([['d2', { option: 1 }]])
  })

  it('selects the card whose text has the focus, not one passed on the way there', async () => {
    const list = two()
    list.decisions[1].context = 'Long. '.repeat(400)
    const wrapper = mountInbox(list)
    await wrapper.get('[data-inbox-item="decision:d1"] [data-decision-option="0"]').trigger('focusin')
    await wrapper.get('[data-inbox-item="decision:d2"] .context').trigger('focusin')
    expect(wrapper.get('[data-inbox-selected="true"]').attributes('data-inbox-item')).toBe('decision:d2')
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision.mock.calls).toEqual([['d2', { option: 0 }]])
  })

  it('goes to the own words with "t" and back to the list, on the same card, with Escape (#795)', async () => {
    const wrapper = mountInbox(two())
    await flushPromises()
    const list = wrapper.get('[data-needs-you]'), field = wrapper.get('[data-inbox-item="decision:d2"] [data-decision-text]')
    field.element.focus()
    await field.trigger('focusin')
    await field.trigger('keydown', { key: 'Escape' })
    expect(document.activeElement).toBe(list.element)
    expect(wrapper.findAll('[data-inbox-selected="true"]').map(card => card.attributes('data-inbox-item'))).toEqual(['decision:d2'])
    await list.trigger('keydown', { key: 't' })
    expect(document.activeElement).toBe(field.element)
  })

  it('keeps the selected card when a poll puts another before it (#789 review)', async () => {
    const wrapper = mountInbox(two())
    const selected = () => wrapper.findAll('[data-inbox-selected="true"]').map(card => card.attributes('data-inbox-item'))
    expect(selected()).toEqual(['decision:d1'])
    const later = two()
    await wrapper.setProps({ needsYou: { ...later, approvals: [approval()] } })
    expect(wrapper.findAll('[data-inbox-item]')[0].attributes('data-inbox-item')).toBe('approval:p1')
    expect(selected()).toEqual(['decision:d1'])
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: '2' })
    await flushPromises()
    expect(mocks.api.answerDecision.mock.calls).toEqual([['d1', { option: 1 }]])
  })

  it('answers nothing in place of a card that went away by itself', async () => {
    const wrapper = mountInbox(two())
    await wrapper.setProps({ needsYou: { decisions: [two().decisions[1]], approvals: [] } })
    expect(wrapper.find('[data-inbox-selected="true"]').exists()).toBe(false)
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
  })

  it('ignores a held key and any key while an answer is on its way, and says once it is sent', async () => {
    let finish
    mocks.api.answerDecision.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = mountInbox(two())
    const list = wrapper.get('[data-needs-you]')
    await list.trigger('keydown', { key: '1', repeat: true })
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
    await list.trigger('keydown', { key: '1' })
    await list.trigger('keydown', { key: '1' })
    expect(mocks.api.answerDecision).toHaveBeenCalledTimes(1)
    finish({})
    await flushPromises()
    expect(wrapper.get('[data-inbox-said]').text()).toBe('Answer sent to Deploy bot.')
  })

  // A browser drops the focus of a button that gets disabled; happy-dom keeps it, so that is done here.
  const browserLike = () => mocks.api.answerDecision.mockImplementationOnce(async () => { await Promise.resolve(); document.activeElement.blur() })
  it('gives the focus back to the button whose answer was refused', async () => {
    const wrapper = mountInbox(two())
    await flushPromises() // The list has taken its first focus.
    const button = wrapper.get('[data-inbox-item="decision:d1"] [data-decision-option="0"]')
    mocks.api.answerDecision.mockImplementationOnce(async () => { document.activeElement.blur(); throw new Error('503') })
    button.element.focus()
    await button.trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(button.element)
  })

  it('gives the focus back to the list after a button answered', async () => {
    browserLike()
    const wrapper = mountInbox(two())
    await flushPromises() // The list has taken its first focus.
    const button = wrapper.get('[data-inbox-item="decision:d1"] [data-decision-option="0"]')
    button.element.focus()
    await button.trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-needs-you]').element)
  })

  it('ignores shortcuts while an answer is being typed', async () => {
    const wrapper = mountInbox({ decisions: [decision()], approvals: [] })
    await wrapper.get('[data-inbox-item="decision:d1"] [data-decision-text]').trigger('keydown', { key: '1' })
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
  })

  it('takes the keyboard when the first question arrives, but not from someone typing', async () => {
    const field = document.createElement('input')
    document.body.append(field)
    const wrapper = mount(NeedsYouInbox, { props: { sessions, needsYou: { decisions: [], approvals: [] } }, attachTo: document.body })
    await wrapper.setProps({ sessions: [], needsYou: { decisions: [], approvals: [] } })
    field.focus()
    await wrapper.setProps({ needsYou: { decisions: [decision()], approvals: [] } })
    expect(document.activeElement).toBe(field)
    await wrapper.setProps({ needsYou: { decisions: [], approvals: [] } })
    field.blur()
    await wrapper.setProps({ needsYou: { decisions: [decision()], approvals: [] } })
    expect(document.activeElement).toBe(wrapper.get('[data-needs-you]').element)
    wrapper.unmount(); field.remove()
  })

  it('takes no room when nothing needs the person; the page says so in its headline', () => {
    const wrapper = mount(NeedsYouInbox, { props: { sessions: [], needsYou: { decisions: [], approvals: [] } } })
    expect(wrapper.text()).toBe('')
  })
})

describe('DecisionBanner', () => {
  it('lists the session\'s open decisions and answers one', async () => {
    const { default: DecisionBanner } = await import('./DecisionBanner.vue')
    mocks.api.listSessionDecisions = vi.fn().mockResolvedValue([
      decision(), decision({ id: 'old', status: 'answered' })
    ].map(d => ({ status: 'pending', ...d })))
    const wrapper = mount(DecisionBanner, { props: { sessionId: 's1' } })
    await flushPromises()
    expect(wrapper.findAll('[data-decision-banner]').map(w => w.attributes('data-decision-banner'))).toEqual(['d1'])
    await wrapper.get('[data-decision-option="0"]').trigger('click')
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d1', { option: 0 })
    expect(mocks.api.listSessionDecisions).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})

describe('HomeView', () => {
  it('hands the polled inbox data to the inbox, not the status helper of the same name', async () => {
    const { default: HomeView } = await import('./HomeView.vue')
    const wrapper = mount(HomeView, { props: { sessions, needsYou: { decisions: [decision()], approvals: [] } } })
    await flushPromises()
    expect(wrapper.find('[data-inbox-item="decision:d1"]').exists()).toBe(true)
    expect(wrapper.find('.headline').text()).toBe('Two agents need an answer')
  })
})
