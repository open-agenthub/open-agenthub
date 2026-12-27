// @vitest-environment happy-dom
// The "Needs you" inbox (#613): decision requests, tool approvals, CLI questions, failures and
// waiting agents of every session in one list, each answerable where it is listed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import DecisionAnswer from './DecisionAnswer.vue'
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

// Past the moment in which a request that just took over the selection ignores the answer keys.
const later = () => { const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 1000) }

afterEach(() => { document.body.innerHTML = ''; vi.clearAllMocks(); vi.restoreAllMocks() })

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
    await wrapper.get('[data-decision-text]').setValue('  use the EU region  ')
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
    expect(card.find('.answer-controls').exists()).toBe(false)
    expect(card.text()).toContain('the owner or a collaborator answers it')
  })

  it('is driven by the keyboard: move, choose an option, approve, open', async () => {
    const wrapper = mountInbox()
    const inbox = wrapper.get('[data-needs-you]')
    // The approval is first: allow it with "a".
    await inbox.trigger('keydown', { key: 'a' })
    await flushPromises()
    expect(mocks.api.decidePermission).toHaveBeenCalledWith('s2', 'p1', 'allow')
    // The decision is selected next: choose its first option with "1".
    later()
    await inbox.trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d1', { option: 0 })
    await inbox.trigger('keydown', { key: 'o' })
    expect(wrapper.emitted('select')[0]).toEqual(['s3'])
  })

  it('ignores shortcuts while an answer is being typed', async () => {
    const wrapper = mountInbox({ decisions: [decision()], approvals: [] })
    await wrapper.get('[data-decision-text]').trigger('keydown', { key: '1' })
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
  })

  it('takes the person to their own words with "t", and back to the list with Escape', async () => {
    const wrapper = mountInbox({ decisions: [decision(), decision({ id: 'd2', question: 'Second?' })], approvals: [] })
    const inbox = wrapper.get('[data-needs-you]')
    await inbox.trigger('keydown', { key: 'j' })
    await inbox.trigger('keydown', { key: 't' })
    const field = wrapper.get('[data-inbox-item="decision:d2"] [data-decision-text]')
    expect(document.activeElement).toBe(field.element)
    await field.setValue('Only ask me about\ndeploys')
    await field.trigger('keydown', { key: 'Escape' })
    expect(document.activeElement).toBe(inbox.element)
    // The draft survives leaving the field.
    await field.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(mocks.api.answerDecision).toHaveBeenCalledWith('d2', { text: 'Only ask me about\ndeploys' })
  })

  it('leaves the keys on a focused button to that button', async () => {
    const wrapper = mountInbox()
    await wrapper.get('[data-decision-option="1"]').trigger('keydown', { key: 'Enter' })
    // "a" on a decision's option must not allow the tool call selected above it.
    await wrapper.get('[data-decision-option="1"]').trigger('keydown', { key: 'a' })
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(mocks.api.decidePermission).not.toHaveBeenCalled()
  })

  it('never answers with a held key', async () => {
    const wrapper = mountInbox({ decisions: [decision(), decision({ id: 'd2' })], approvals: [] })
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: '1', repeat: true })
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: 'j', repeat: true })
    expect(wrapper.get('[data-inbox-item="decision:d2"]').attributes('data-inbox-selected')).toBe('true')
  })

  it('selects nothing when the selected request is answered elsewhere, so the next key hits no other', async () => {
    const wrapper = mountInbox({ decisions: [decision(), decision({ id: 'd2' })], approvals: [] })
    const inbox = wrapper.get('[data-needs-you]')
    await wrapper.setProps({ needsYou: { decisions: [decision({ id: 'd2' })], approvals: [approval()] } })
    for (const key of ['1', 'a', 'o', 't']) await inbox.trigger('keydown', { key })
    expect(mocks.api.answerDecision).not.toHaveBeenCalled()
    expect(mocks.api.decidePermission).not.toHaveBeenCalled()
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(wrapper.find('[data-inbox-selected="true"]').exists()).toBe(false)
    await inbox.trigger('keydown', { key: 'j' })
    expect(wrapper.find('[data-inbox-selected="true"]').exists()).toBe(true)
  })

  it('takes no second answer from a double press, while sending or right after', async () => {
    let finish
    mocks.api.answerDecision.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = mountInbox({ decisions: [decision(), decision({ id: 'd2' })], approvals: [] })
    const inbox = wrapper.get('[data-needs-you]')
    await inbox.trigger('keydown', { key: '1' })
    await inbox.trigger('keydown', { key: '1' })
    finish({})
    await flushPromises()
    await inbox.trigger('keydown', { key: '1' })
    expect(mocks.api.answerDecision.mock.calls.map(([id]) => id)).toEqual(['d1'])
    later()
    await inbox.trigger('keydown', { key: '1' })
    expect(mocks.api.answerDecision.mock.calls.map(([id]) => id)).toEqual(['d1', 'd2'])
  })

  it('keeps the selected request when a more urgent one arrives above it', async () => {
    const wrapper = mountInbox({ decisions: [decision()], approvals: [] })
    await wrapper.setProps({ needsYou: { decisions: [decision(), decision({ id: 'hot', urgency: 'high' })], approvals: [] } })
    await wrapper.get('[data-needs-you]').trigger('keydown', { key: '1' })
    await flushPromises()
    expect(mocks.api.answerDecision.mock.calls).toEqual([['d1', { option: 0 }]])
    // The next item takes its place once it is gone.
    expect(wrapper.get('[data-inbox-item="question:s3"]').attributes('data-inbox-selected')).toBe('true')
  })

  it('shows the calm state when nothing needs the person', () => {
    const wrapper = mount(NeedsYouInbox, { props: { sessions: [], needsYou: { decisions: [], approvals: [] } } })
    expect(wrapper.text()).toContain('NOTHING NEEDS YOU')
  })
})

describe('DecisionAnswer', () => {
  const answerWith = props => mount(DecisionAnswer, { props: { options: ['Yes', 'No'], allowText: true, ...props }, attachTo: document.body })

  it('offers the options and the person\'s own words, and only options when the agent asked for that', () => {
    expect(answerWith().get('[data-decision-text]').attributes('placeholder')).toBe('Answer in your own words…')
    expect(answerWith({ allowText: false }).find('[data-decision-text]').exists()).toBe(false)
  })

  it('answers the request whose button has focus: 1–9 choose once, "t" goes to the field', async () => {
    const outer = vi.fn()
    document.body.addEventListener('keydown', outer)
    const wrapper = answerWith()
    const button = wrapper.get('[data-decision-option="0"]')
    await button.trigger('keydown', { key: '2' })
    await button.trigger('keydown', { key: '3' })
    await button.trigger('keydown', { key: 't' })
    expect(wrapper.emitted('answer')).toEqual([[{ option: 1 }]])
    expect(document.activeElement).toBe(wrapper.get('[data-decision-text]').element)
    // The list around it saw only the key this request has no use for.
    expect(outer.mock.calls.map(([event]) => event.key)).toEqual(['3'])
    document.body.removeEventListener('keydown', outer)
  })

  it('ignores a held key, and a digit on Send, which would lose the typed text', async () => {
    const wrapper = answerWith()
    await wrapper.get('[data-decision-text]').setValue('my answer')
    await wrapper.get('button[type="submit"]').trigger('keydown', { key: '1' })
    await wrapper.get('[data-decision-option="0"]').trigger('keydown', { key: '1', repeat: true })
    expect(wrapper.emitted('answer')).toBeUndefined()
    expect(wrapper.get('[data-decision-text]').element.value).toBe('my answer')
  })

  it('sends with Enter, breaks the line with Shift+Enter, and never sends blank or while composing', async () => {
    const wrapper = answerWith()
    const field = wrapper.get('[data-decision-text]')
    await field.setValue('   ')
    await field.trigger('keydown', { key: 'Enter' })
    await field.setValue('2 of them')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    await field.trigger('keydown', { key: 'Enter', isComposing: true })
    await field.trigger('keydown', { key: '2' })
    expect(wrapper.emitted('answer')).toBeUndefined()
    await field.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('answer')).toEqual([[{ text: '2 of them' }]])
  })

  it('keeps a paste over the limit whole, says so, and does not send it', async () => {
    const wrapper = answerWith({ question: 'Deploy?' })
    expect(wrapper.attributes('aria-label')).toBe('Answer: Deploy?')
    const field = wrapper.get('[data-decision-text]')
    await field.setValue('x'.repeat(4001))
    await field.trigger('keydown', { key: 'Enter' })
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('answer')).toBeUndefined()
    expect(field.element.value).toHaveLength(4001)
    expect(field.attributes('maxlength')).toBeUndefined()
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[role="alert"]').text()).toBe('4,001 of 4,000 characters. Shorten your answer to send it.')
    // Blanks around it do not count: the backend trims them.
    await field.setValue(` ${'x'.repeat(4000)}\n`)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await field.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('answer')).toEqual([[{ text: 'x'.repeat(4000) }]])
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
    mocks.api.usageSummary = vi.fn().mockRejectedValue(new Error('off'))
    mocks.api.usageSessions = vi.fn().mockRejectedValue(new Error('off'))
    const wrapper = mount(HomeView, { props: { sessions, needsYou: { decisions: [decision()], approvals: [] } } })
    await flushPromises()
    expect(wrapper.find('[data-inbox-item="decision:d1"]').exists()).toBe(true)
    expect(wrapper.find('.headline').text()).toBe('4 things need you.')
  })
})
