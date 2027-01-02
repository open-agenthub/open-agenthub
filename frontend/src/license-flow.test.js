// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'
import AdminView from './components/AdminView.vue'
import { resetToasts, toasts } from './lib/toasts.js'

const mocks = vi.hoisted(() => ({
  api: {
    listSessions: vi.fn(), listProjects: vi.fn(), adminAccess: vi.fn(),
    resumeSession: vi.fn(), pauseSession: vi.fn(), deleteSession: vi.fn(),
    activateLicense: vi.fn(), adminOverview: vi.fn(), startLicenseCheckout: vi.fn(),
    setUserSeat: vi.fn(), deactivateLicense: vi.fn()
  },
  auth: { enabled: false, isAuthenticated: true, user: 'tester', email: 'tester@example.dev', login: vi.fn(), logout: vi.fn() },
  config: { gitEnabled: false, version: 'dev', repoUrl: '' }
}))

vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: mocks.config }))
vi.mock('../api.js', () => ({ api: mocks.api, auth: mocks.auth, config: mocks.config }))

const appStubs = {
  ProjectSidebar: true, TerminalView: true, AdminView: true, NewSessionDialog: true,
  EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true,
  SharedSessionView: true, HomeView: true, SessionsView: true, UsageView: true,
  SettingsView: { props: ['initialTab'], template: '<div class="settings-tab">{{ initialTab }}</div>' }
}

describe('license checkout return', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(1)
    mocks.api.listSessions.mockResolvedValue([])
    mocks.api.listProjects.mockResolvedValue([])
    mocks.api.adminAccess.mockResolvedValue({ isAdmin: true })
    mocks.api.activateLicense.mockResolvedValue({ valid: true })
    history.replaceState({}, '', '/')
    resetToasts()
  })
  afterEach(() => vi.restoreAllMocks())

  it('activates the returned license and opens the users tab', async () => {
    history.replaceState({}, '', '/license/activate?license=tok-123')
    const wrapper = mount(App, { global: { stubs: appStubs } })
    await flushPromises()

    expect(mocks.api.activateLicense).toHaveBeenCalledWith('tok-123')
    expect(wrapper.get('.settings-tab').text()).toBe('users')
    expect(wrapper.get('[data-toast-kind="ok"]').text()).toContain('activated')
    // The checkout return lands on the users tab's own path, with the token stripped so a
    // reload does not activate it a second time.
    expect(location.pathname).toBe('/settings/users')
    expect(location.search).toBe('')
    expect(toasts).toMatchObject([{ kind: 'ok', sticky: false }])

    // The reload itself: what the address holds by now, in a new page.
    wrapper.unmount()
    const reloaded = mount(App, { global: { stubs: appStubs } })
    await flushPromises()
    expect(mocks.api.activateLicense).toHaveBeenCalledTimes(1)
    expect(reloaded.get('.settings-tab').text()).toBe('users')
    reloaded.unmount()
  })

  it('takes the token out of the address before the hub has answered', async () => {
    mocks.api.activateLicense.mockReturnValue(new Promise(() => {}))
    history.replaceState({}, '', '/license/activate?license=tok-123')
    const entries = history.length
    const wrapper = mount(App, { global: { stubs: appStubs } })
    await flushPromises()
    expect(location.pathname + location.search).toBe('/settings/users')
    // Replaced, not added: Back must not lead to the token.
    expect(history.length).toBe(entries)
    wrapper.unmount()
  })

  it('shows a pending banner when payment is still settling', async () => {
    history.replaceState({}, '', '/license/activate?checkout=pending')
    const wrapper = mount(App, { global: { stubs: appStubs } })
    await flushPromises()

    expect(mocks.api.activateLicense).not.toHaveBeenCalled()
    expect(wrapper.get('[data-toast-kind="warn"]').text()).toContain('email')
    expect(toasts).toMatchObject([{ kind: 'warn', sticky: true }])
    expect(wrapper.get('.settings-tab').text()).toBe('users')
    expect(location.pathname).toBe('/settings/users')
  })

  it('surfaces activation failures', async () => {
    mocks.api.activateLicense.mockRejectedValue(new Error('bad token'))
    history.replaceState({}, '', '/license/activate?license=broken')
    const wrapper = mount(App, { global: { stubs: appStubs } })
    await flushPromises()

    expect(wrapper.get('[data-toast-kind="error"]').text()).toContain('bad token')
    expect(toasts).toMatchObject([{ kind: 'error', sticky: true }])
    expect(location.pathname + location.search).toBe('/settings/users')
  })
})

describe('AdminView license states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.api.startLicenseCheckout.mockResolvedValue({ url: 'https://checkout.example.com/session' })
  })

  const overview = (valid) => ({
    isAdmin: true,
    license: valid
      ? { valid: true, present: true, plan: 'subscription', seats: 5, org: 'Example Company', validUntil: '2027-01-01' }
      : { valid: false, present: false, reason: 'No license activated.' },
    seats: { used: 2, included: valid ? 5 : 0 },
    users: [
      { owner: 'alice', licensed: true, updatedAt: '2026-07-01' },
      { owner: 'bob', licensed: true, updatedAt: '2026-07-02' }
    ],
    billingPortalUrl: '',
    lastCheckIn: null
  })

  it('keeps license removal errors in the dialog', async () => {
    mocks.api.adminOverview.mockResolvedValue(overview(true))
    mocks.api.deactivateLicense.mockRejectedValueOnce(new Error('Please retry'))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'license' } })
    await flushPromises()
    await wrapper.get('button.danger').trigger('click')
    expect(mocks.api.deactivateLicense).not.toHaveBeenCalled()
    await wrapper.get('dialog form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('dialog [role=alert]').text()).toBe('Please retry')
    wrapper.unmount()
  })

  it('shows unlicensed badges and the get-license button without a license', async () => {
    mocks.api.adminOverview.mockResolvedValue(overview(false))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'seats' } })
    await flushPromises()

    expect(wrapper.findAll('[data-user-unlicensed]')).toHaveLength(2)
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false)
    expect(wrapper.find('[data-get-license]').exists()).toBe(true)
  })

  it('starts the checkout with a same-origin return URL', async () => {
    mocks.api.adminOverview.mockResolvedValue(overview(false))
    const origin = location.origin
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'billing' } })
    await flushPromises()

    await wrapper.get('[data-get-license]').trigger('click')
    const emailInput = wrapper.get('input[type="email"]')
    await emailInput.setValue('billing@example.com')
    await wrapper.get('.checkout-form input[placeholder="Example Company"]').setValue('Example Company')
    await wrapper.get('[data-start-checkout]').trigger('click')
    await flushPromises()

    expect(mocks.api.startLicenseCheckout).toHaveBeenCalledWith(expect.objectContaining({
      email: 'billing@example.com',
      org: 'Example Company',
      returnUrl: `${origin}/license/activate`
    }))
  })

  it('keeps seat checkboxes when the license is active', async () => {
    mocks.api.adminOverview.mockResolvedValue(overview(true))
    const wrapper = mount(AdminView, { props: { embedded: true, section: 'seats' } })
    await flushPromises()

    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2)
    expect(wrapper.find('[data-user-unlicensed]').exists()).toBe(false)
    expect(wrapper.find('[data-get-license]').exists()).toBe(false)
  })
})
