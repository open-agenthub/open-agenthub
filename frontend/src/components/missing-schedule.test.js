// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { resetToasts, toasts } from '../lib/toasts.js'
import { sessionLine, sessionMark } from '../lib/status.js'
import MissingSchedule from './MissingSchedule.vue'
import SessionList from './SessionList.vue'
import SessionsView from './SessionsView.vue'
import SessionStoppedNotice from './workspace/SessionStoppedNotice.vue'

const mocks = vi.hoisted(() => ({ api: {} }))
vi.mock('../api.js', () => ({ api: mocks.api, config: {}, auth: { user: 'alice' } }))
const routine = more => ({ id: 'r1', title: 'Daily report', mode: 'Scheduled', phase: 'Scheduled', schedule: '0 6 * * *', timeZone: 'Etc/UTC', repos: [], agent: 'Claude', scheduleState: 'missing', ...more })
const text = wrapper => wrapper.text().replace(/\s+/g, ' ')
beforeEach(() => { resetToasts(); mocks.api.createScheduleAgain = vi.fn().mockResolvedValue(routine({ scheduleState: null, nextRunAt: '2027-01-02T06:00:00Z' })) })

it('says what is wrong, what the button does, and nothing when all is well or unknown', () => {
  const shown = session => mount(MissingSchedule, { props: { session } })
  expect(shown(routine({ scheduleState: null })).html()).toBe('<!--v-if-->')
  expect(shown(routine({ scheduleState: 'unknown' })).html()).toBe('<!--v-if-->')
  expect(text(shown(routine()))).toBe('No schedule in the cluster. This routine does not run. If you create the schedule again, it starts on its schedule right away, also if it was paused before. Create schedule again')
  expect(text(shown(routine({ scheduleSources: 'unknown' })))).toMatch(/created with its own API sources, check them afterwards.*Create schedule again$/)
  const lost = shown(routine({ scheduleSources: 'lost' }))
  expect(text(lost)).toMatch(/has to be created as a new routine\.$/)
  expect(lost.find('[data-create-schedule]').exists()).toBe(false)
})

it('offers the button to the owner only, and tells a collaborator whom to ask', () => {
  const shown = (accessRole, props) => mount(MissingSchedule, { props: { session: routine({ accessRole, sharedBy: 'bob' }), ...props } })
  const collaborator = shown('Collaborator'), viewer = shown('Viewer')
  expect(text(collaborator)).toBe('No schedule in the cluster. This routine does not run. Ask bob to create it again.')
  expect(text(viewer)).toBe('No schedule in the cluster. This routine does not run.')
  for (const wrapper of [collaborator, viewer, shown('Owner', { readonly: true })]) expect(wrapper.find('button').exists()).toBe(false)
})

it('creates one schedule for two presses, and says when it runs next', async () => {
  let answer
  mocks.api.createScheduleAgain = vi.fn(() => new Promise(resolve => { answer = resolve }))
  const refresh = vi.fn()
  const wrapper = mount(MissingSchedule, { props: { session: routine() }, global: { provide: { refreshSessions: refresh } } })
  await wrapper.get('[data-create-schedule]').trigger('click')
  await wrapper.get('[data-create-schedule]').trigger('click')
  expect(mocks.api.createScheduleAgain).toHaveBeenCalledOnce()
  expect(wrapper.get('[data-create-schedule]').attributes('aria-disabled')).toBe('true')
  answer({ nextRunAt: '2027-01-02T06:00:00Z', timeZone: 'Etc/UTC' })
  await flushPromises()
  expect(refresh).toHaveBeenCalledOnce()
  expect(toasts[0].text).toMatch(/^“Daily report” has its schedule again\. Next run: /)
})

it('shows the reason of a refusal and looks again', async () => {
  mocks.api.createScheduleAgain = vi.fn().mockRejectedValue(Object.assign(new Error('No stored secret with id ‘a’.'), { status: 400 }))
  const refresh = vi.fn()
  const wrapper = mount(MissingSchedule, { props: { session: routine() }, global: { provide: { refreshSessions: refresh } } })
  await wrapper.get('[data-create-schedule]').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe('No stored secret with id ‘a’.')
  expect(wrapper.get('[data-create-schedule]').attributes('aria-disabled')).toBeUndefined()
  expect(refresh).toHaveBeenCalledOnce()
})

it('stands in the list, where a press does not open the routine and the focus stays in the row', async () => {
  const wrapper = mount(SessionsView, { props: { sessions: [routine()], projects: [], routines: true }, attachTo: document.body,
    global: { provide: { refreshSessions: () => wrapper.setProps({ sessions: [routine({ scheduleState: null, nextRunAt: '2027-01-02T06:00:00Z' })] }) } } })
  expect(wrapper.text()).not.toMatch(/Next run|Scheduled/)
  wrapper.get('[data-create-schedule]').element.focus()
  await wrapper.get('[data-create-schedule]').trigger('click')
  await flushPromises()
  expect(wrapper.emitted('select')).toBeUndefined()
  expect(wrapper.find('[data-missing-schedule]').exists()).toBe(false)
  expect(wrapper.text()).toMatch(/Next run/)
  expect(document.activeElement).toBe(wrapper.get('[data-session-open]').element)
  wrapper.unmount()
})

it('is marked in the sidebar and named on the routine’s page', () => {
  const list = mount(SessionList, { props: { sessions: [routine(), routine({ id: 'r2', scheduleState: 'unknown' })], active: '' } })
  expect(list.findAll('[data-schedule-missing]').map(e => e.text())).toEqual(['No schedule · does not run'])
  expect(sessionMark(routine())).toBe('failed')
  expect(sessionLine(routine())).toBe('No schedule')
  const notice = mount(SessionStoppedNotice, { props: { session: routine() } })
  // Not "waiting for its schedule" beside it.
  expect(notice.findAll('strong').map(e => e.text())).toEqual(['No schedule in the cluster.'])
  expect(notice.find('[data-create-schedule]').exists()).toBe(true)
  expect(mount(SessionStoppedNotice, { props: { session: routine(), sharedToken: 't' } }).find('[data-create-schedule]').exists()).toBe(false)
})
