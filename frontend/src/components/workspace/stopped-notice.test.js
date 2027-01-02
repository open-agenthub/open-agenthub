// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SessionStoppedNotice from './SessionStoppedNotice.vue'
const session = { id: 's1', phase: 'Paused', accessRole: 'Owner', canResume: true }
describe('stopped session notice', () => {
  it.each(['Owner', 'Collaborator', 'Viewer'])('respects lifecycle rights for %s', async accessRole => {
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...session, accessRole } } })
    expect(wrapper.find('[data-stopped-resume]').exists()).toBe(accessRole === 'Owner')
    if (accessRole === 'Owner') {
      await wrapper.find('button').trigger('click')
      expect(wrapper.emitted('resume')).toEqual([['s1']])
    }
  })
  it('hides resume on shared links even with an owner-shaped record', () => {
    expect(mount(SessionStoppedNotice, { props: { session, sharedToken: 'view-token' } }).find('button').exists()).toBe(false)
  })
  it('follows transitions and the backend resume flag', async () => {
    const wrapper = mount(SessionStoppedNotice, { props: { session } })
    expect(wrapper.text()).toContain('Session is paused')
    await wrapper.setProps({ session: { ...session, phase: 'Running' } })
    expect(wrapper.find('[data-session-stopped]').exists()).toBe(false)
    await wrapper.setProps({ session: { ...session, phase: 'Failed', failureReason: 'Could not clone repository', canResume: false } })
    expect(wrapper.text()).toContain('Session has failed')
    expect(wrapper.text()).toContain('Could not clone repository')
    expect(wrapper.find('[data-stopped-resume]').exists()).toBe(false)
    await wrapper.get('[data-stopped-failure-details]').trigger('click')
    expect(wrapper.emitted('failure-details')).toHaveLength(1)
  })
  it('shows the whole reason of a run that stopped at a sign-in, because it says what to do (#975)', () => {
    const summary = failureReason => mount(SessionStoppedNotice, { props: { session: { ...session, mode: 'Scheduled', phase: 'Failed', canResume: false, failureReason } } }).get('.failure-summary')
    expect(summary('The run stopped: example.com asks for a code. Do the task in a session and enter the code in its browser.').classes()).toContain('whole')
    expect(summary('Could not clone repository').classes()).not.toContain('whole')
  })
  it('offers Resume and the reason after running out of memory, and does not say it never started', async () => {
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...session, phase: 'Failed', canResume: true, accessRole: 'Owner',
      failureReason: "Ran out of memory (limit 20Gi). Increase the session's memory limit, then resume it." } } })
    expect(wrapper.get('strong').text()).toBe('Session has failed')
    expect(wrapper.text()).toContain('Ran out of memory (limit 20Gi)')
    expect(wrapper.get('[data-stopped-failure-details]').text()).toBe('View failure details')
    expect(wrapper.text()).not.toMatch(/start/i)
    await wrapper.get('[data-stopped-resume]').trigger('click')
    expect(wrapper.emitted('resume')).toHaveLength(1)
    await wrapper.get('[data-stopped-memory-limit]').trigger('click')
    expect(wrapper.emitted('memory-limit')).toHaveLength(1)
  })
  it('offers the memory limit only to somebody who can change it, and only for that reason', () => {
    const failed = { ...session, phase: 'Failed', failureReason: "Ran out of memory (limit 20Gi). Increase the session's memory limit, then resume it." }
    const offered = (extra, props) => mount(SessionStoppedNotice, { props: { session: { ...failed, ...extra }, ...props } }).find('[data-stopped-memory-limit]').exists()
    expect(offered({})).toBe(true)
    expect(offered({ failureReason: "Ran out of memory. The last estimate was 19.2 of 20 GiB, 12 s before it stopped. The session probably reached its limit. Increase the session's memory limit, then resume it." })).toBe(true)
    expect(offered({ failureReason: "Ran out of memory. The last estimate was 1 of 1 GiB, 12 s before it stopped. The session probably reached its limit. Increase the session's memory limit, then resume it." })).toBe(true)
    for (const extra of [{ accessRole: 'Collaborator' }, { accessRole: 'Viewer' }, { mode: 'Scheduled' }, { phase: 'Paused' },
      { failureReason: 'clone: the script said: Ran out of memory' }, { interruption: { state: 'gaveUp' } }]) expect(offered(extra), JSON.stringify(extra)).toBe(false)
    expect(offered({}, { sharedToken: 'view-token' })).toBe(false)
    expect(offered({ failureReason: "Ran out of memory. Increase the session's memory limit, then resume it." })).toBe(true)
  })
  it("does not offer a higher limit at the hub's maximum, and says so in full", () => {
    const failureReason = 'Ran out of memory (limit 20Gi), the most this hub allows for a session. Ask your administrator to raise it, or give the agent smaller steps.'
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...session, phase: 'Failed', failureReason } } })
    expect(wrapper.find('[data-stopped-memory-limit]').exists()).toBe(false)
    expect(wrapper.find('[data-stopped-resume]').exists()).toBe(true)
    expect(wrapper.get('.failure-summary').classes()).toContain('whole')
    expect(wrapper.get('.failure-summary').text()).toBe(failureReason)
  })
  it('announces a restart after an interruption while the new pod starts (#621)', () => {
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...session, phase: 'Pending', canResume: false,
      interruption: { state: 'restarting', attempts: 2 } } } })
    expect(wrapper.text()).toContain('Restarting after an interruption')
    expect(wrapper.find('[data-session-interruption]').text()).toContain('(attempt 2)')
    expect(wrapper.find('button').exists()).toBe(false)
  })
  it('says why a session was left paused after an interruption, with one-click resume', async () => {
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...session,
      interruption: { state: 'gaveUp', attempts: 5, reason: 'The session stopped because the platform lost its pod, and 5 automatic restarts did not bring it back.' } } } })
    expect(wrapper.text()).toContain('Paused after an interruption')
    expect(wrapper.find('[data-session-interruption]').text()).toContain('5 automatic restarts')
    await wrapper.find('[data-stopped-resume]').trigger('click')
    expect(wrapper.emitted('resume')).toEqual([['s1']])
  })
  it('shows a waiting schedule’s task, and nothing for a record that carries none (#724)', () => {
    const scheduled = { ...session, mode: 'Scheduled', phase: 'Scheduled', canResume: false, nextRunAt: '2026-12-23T06:00:00Z', timeZone: 'Etc/UTC' }
    const wrapper = mount(SessionStoppedNotice, { props: { session: { ...scheduled, prompt: 'Summarise the night\nand post it' } } })
    expect(wrapper.text()).toContain('Session is waiting for its schedule')
    expect(wrapper.get('[data-session-task-text]').text()).toBe('Summarise the night\nand post it')
    // A share's record has no prompt field, so a recipient sees no more than before.
    expect(mount(SessionStoppedNotice, { props: { session: { ...scheduled, accessRole: 'Viewer' } } }).find('[data-session-task]').exists()).toBe(false)
    expect(mount(SessionStoppedNotice, { props: { session: { ...session, mode: 'Autonomous', prompt: 'x' } } }).find('[data-session-task]').exists()).toBe(false)
  })
  it('does not point at a conversation above when none is saved yet (#728)', () => {
    const waiting = { ...session, mode: 'Scheduled', phase: 'Scheduled', canResume: false }
    expect(mount(SessionStoppedNotice, { props: { session: waiting } }).text()).toContain('Your conversation stays readable above.')
    const empty = mount(SessionStoppedNotice, { props: { session: waiting, conversationEmpty: true } })
    expect(empty.text()).not.toContain('conversation stays readable')
    expect(empty.find('[data-stopped-not-running]').exists()).toBe(false)
    const paused = mount(SessionStoppedNotice, { props: { session, conversationEmpty: true } })
    expect(paused.get('[data-stopped-not-running]').text()).toBe('The agent is not running.')
  })
})
