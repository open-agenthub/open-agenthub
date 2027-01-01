// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ adminOverview: vi.fn(), startLicenseCheckout: vi.fn(), claimLicense: vi.fn() }))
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

describe('admin overview recovery', () => {
  const view = section => mount(AdminView, {
    props: { embedded: true, section }, global: { stubs: { UserRolesCard: true } }
  })

  it.each(['seats', 'billing', 'license'])('lets %s recover from a failed first load', async section => {
    mocks.adminOverview.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(overview())
    const wrapper = view(section)
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
    expect(wrapper.find('section.card').exists()).toBe(false)
    await wrapper.get('[data-overview-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-overview-retry]').exists()).toBe(false)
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

  it.each(['start-checkout', 'claim-license'])('keeps the form after %s fails', async action => {
    mocks.adminOverview.mockResolvedValueOnce(overview({ license: {} }))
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
