// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ adminOverview: vi.fn(), activateLicense: vi.fn(), startLicenseCheckout: vi.fn(), claimLicense: vi.fn() }))
vi.mock('../api.js', () => ({ api: mocks, auth: {} }))
import AdminView from './AdminView.vue'

const overview = (extra = {}) => ({
  license: { present: true, valid: true, seats: 5, plan: 'subscription' },
  seats: { used: 1, included: 5 }, users: [], lastCheckIn: null,
  featuresStopAt: '2026-11-10T12:00:00Z', lastReportError: 'License service rejected the report (HTTP 503).',
  lastReportErrorAt: '2026-11-07T12:00:00Z', reportWarning: true, ...extra
})

beforeEach(() => vi.resetAllMocks())
describe('licence report health', () => {
  it('shows never-reported state, signed stop date and the persisted error on the license tab', async () => {
    mocks.adminOverview.mockResolvedValue(overview())
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'license' } })
    await flushPromises()
    expect(wrapper.get('[data-report-health]').text()).toContain('never')
    expect(wrapper.get('[data-report-health]').text()).toContain('HTTP 503')
    expect(wrapper.get('[data-report-health]').text()).toContain('Enterprise features stop without renewal')
    expect(wrapper.get('[data-report-warning]').attributes('role')).toBe('alert')
    wrapper.unmount()
  })
  it('refreshes successful recovery and removes the warning', async () => {
    mocks.adminOverview.mockResolvedValueOnce(overview()).mockResolvedValueOnce(overview({
      lastCheckIn: '2026-11-07T13:00:00Z', lastReportError: null, lastReportErrorAt: null,
      featuresStopAt: '2026-12-22T13:00:00Z', reportWarning: false
    }))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'license' } })
    await flushPromises()
    await wrapper.get('[data-refresh-report]').trigger('click')
    await flushPromises()
    expect(mocks.adminOverview).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-report-warning]').exists()).toBe(false)
    expect(wrapper.get('[data-report-health]').text()).not.toContain('HTTP 503')
    expect(wrapper.get('[data-report-health]').text()).toContain('none')
    wrapper.unmount()
  })
})

describe('addresses', () => {
  it('counts the addresses that are not confirmed or not known to be', async () => {
    const user = (owner, email, emailVerified) => ({ owner, email, emailVerified, licensed: true, updatedAt: '2026-11-07T12:00:00Z' })
    mocks.adminOverview.mockResolvedValue(overview({ users: [user('a', 'a@example.com', false), user('b', 'b@example.com', null),
      user('c', 'c@example.com', null), user('d', 'd@example.com', true), user('e', null, null)] }))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'seats' } })
    await flushPromises()
    expect(wrapper.get('[data-addresses-unconfirmed]').text()).toContain('1 account with')
    expect(wrapper.get('[data-addresses-unknown]').text()).toContain('2 accounts where')
    expect(wrapper.text()).toContain('a@example.com (not confirmed)')
    expect(wrapper.text()).not.toContain('b@example.com (not confirmed)')
    wrapper.unmount()
  })
  it('says nothing when every address is confirmed or there is none', async () => {
    mocks.adminOverview.mockResolvedValue(overview({ users: [
      { owner: 'd', email: 'd@example.com', emailVerified: true }, { owner: 'e', email: null, emailVerified: null }] }))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'seats' } })
    await flushPromises()
    expect(wrapper.find('[data-addresses-unconfirmed]').exists()).toBe(false)
    expect(wrapper.find('[data-addresses-unknown]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('admin overview recovery', () => {
  const view = section => mount(AdminView, {
    attachTo: document.body, props: { embedded: true, section }, global: { stubs: { UserRolesCard: true } }
  })

  it.each(['seats', 'billing', 'license'])('lets %s recover from a failed first load', async section => {
    mocks.adminOverview.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(overview())
    const wrapper = view(section)
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
    expect(wrapper.find('section.card').exists()).toBe(false)
    wrapper.get('[data-overview-retry]').element.focus()
    await wrapper.get('[data-overview-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-overview-retry]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('.pane-head').element)
    expect(wrapper.find('section.card').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps the previous report until a refresh succeeds', async () => {
    mocks.adminOverview.mockResolvedValueOnce(overview()).mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce(overview({ lastReportError: null }))
    const wrapper = view('license')
    await flushPromises()
    await wrapper.get('[data-refresh-report]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('may be out of date')
    expect(wrapper.get('[data-report-health]').text()).toContain('HTTP 503')
    await wrapper.get('[data-overview-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('may be out of date')
    expect(wrapper.get('[data-report-health]').text()).not.toContain('HTTP 503')
    wrapper.unmount()
  })

  it('keeps focus through another failure and does not steal it on success', async () => {
    let finish
    mocks.adminOverview.mockRejectedValueOnce(new Error('503'))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(overview())
    const wrapper = view('license')
    await flushPromises()
    const retry = wrapper.get('[data-overview-retry]')
    retry.element.focus()
    await retry.trigger('click')
    expect(retry.attributes('aria-disabled')).toBe('true')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    await retry.trigger('click')
    expect(mocks.adminOverview).toHaveBeenCalledTimes(2)
    finish({ users: [] })
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
    expect(document.activeElement).toBe(retry.element)
    const other = document.body.appendChild(document.createElement('button'))
    await retry.trigger('click')
    other.focus()
    await flushPromises()
    expect(document.activeElement).toBe(other)
    other.remove()
    wrapper.unmount()
  })

  it('keeps the previous license for an incomplete refresh', async () => {
    mocks.adminOverview.mockResolvedValueOnce(overview()).mockResolvedValueOnce({ users: [] })
    const wrapper = view('license')
    await flushPromises()
    await wrapper.get('[data-refresh-report]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('may be out of date')
    expect(wrapper.get('[data-report-health]').text()).toContain('HTTP 503')
    expect(wrapper.find('[data-get-license]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('ignores a refresh that arrives after the new license report', async () => {
    let finish
    mocks.adminOverview.mockResolvedValueOnce(overview())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(overview({ lastReportError: 'Current report' }))
    mocks.activateLicense.mockResolvedValueOnce()
    const wrapper = view('license')
    await flushPromises()
    await wrapper.get('[data-refresh-report]').trigger('click')
    await wrapper.get('textarea').setValue('fixture')
    await wrapper.get('button.primary').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-report-health]').text()).toContain('Current report')
    finish(overview())
    await flushPromises()
    expect(wrapper.get('[data-report-health]').text()).toContain('Current report')
    wrapper.unmount()
  })

  it('keeps the action error when another overview request fails', async () => {
    mocks.adminOverview.mockResolvedValueOnce(overview()).mockRejectedValue(new Error('503'))
    mocks.activateLicense.mockRejectedValueOnce(new Error('Activation failed'))
    const wrapper = view('license')
    await flushPromises()
    await wrapper.get('[data-refresh-report]').trigger('click')
    await flushPromises()
    await wrapper.get('textarea').setValue('fixture')
    await wrapper.get('button.primary').trigger('click')
    await flushPromises()
    await wrapper.get('[data-overview-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Activation failed')
    expect(wrapper.text()).toContain('may be out of date')
    wrapper.unmount()
  })

  it.each(['start-checkout', 'claim-license'])('keeps the form after %s fails', async action => {
    mocks.adminOverview.mockResolvedValueOnce(overview({ license: { valid: false } }))
    const method = action === 'start-checkout' ? mocks.startLicenseCheckout : mocks.claimLicense
    method.mockRejectedValueOnce(new Error('Action failed'))
    const wrapper = view('billing')
    await flushPromises()
    await wrapper.get('[data-get-license]').trigger('click')
    await wrapper.get('input[type=email]').setValue('billing@example.com')
    await wrapper.get('input[placeholder="Example Company"]').setValue('Example')
    await wrapper.get('[data-' + action + ']').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Action failed')
    expect(wrapper.get('input[type=email]').element.value).toBe('billing@example.com')
    expect(wrapper.find('[data-overview-retry]').exists()).toBe(false)
    wrapper.unmount()
  })
})
