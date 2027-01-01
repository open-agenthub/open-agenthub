// @vitest-environment happy-dom
// The Workspace has no header (#648): the app's top bar is gone, search, Settings and the profile
// sit in the sidebar (or its rail when collapsed), and the session's own controls in a bar at the
// bottom. These pin that every control that lived in a header still has a place.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'

const mocks = vi.hoisted(() => ({
  api: { listSessions: vi.fn(), listProjects: vi.fn(), adminAccess: vi.fn() },
  auth: { enabled: true, isAuthenticated: true, user: 'alice', login: vi.fn(), logout: vi.fn() },
  config: { gitEnabled: false, version: 'dev', repoUrl: '' }
}))
vi.mock('./api.js', () => ({ api: mocks.api, auth: mocks.auth, config: mocks.config }))
const stubs = { ProjectSidebar: true, SettingsView: { props: ['initialTab'], template: '<div data-settings-stub>{{ initialTab }}</div>' }, AdminView: true,
  NewSessionDialog: true, EditSessionDialog: true, DuplicateSessionDialog: true, ShareSessionDialog: true, SharedSessionView: true, HomeView: true,
  TerminalView: { props: ['session', 'showTitle', 'navigationOpen'], emits: ['navigation'],
    template: `<div data-terminal-stub :data-show-title="String(showTitle)" :data-navigation-open="String(navigationOpen)"><button data-stub-nav @click="$emit('navigation')">nav</button></div>` } }

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(globalThis, 'setInterval').mockReturnValue(1)
  mocks.api.listSessions.mockResolvedValue([{ id: 's1', title: 'Refactor billing', phase: 'Running', mode: 'Interactive' }])
  mocks.api.listProjects.mockResolvedValue([])
  mocks.api.adminAccess.mockResolvedValue({ isAdmin: false })
  history.replaceState({}, '', '/')
})
afterEach(() => { vi.restoreAllMocks() })

// The drawer exists on a phone only; happy-dom's window is a desktop's.
function asPhone() { vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: query.includes('max-width: 760px'), addEventListener() {}, removeEventListener() {} })) }
async function app(path = '/') {
  history.replaceState({}, '', path)
  const wrapper = mount(App, { global: { stubs }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('app shell without a top bar (#648)', () => {
  it('has no top bar; search, profile, Settings and sign-out are in the sidebar', async () => {
    const wrapper = await app()
    expect(wrapper.find('.topbar').exists()).toBe(false)
    const side = wrapper.get('[data-sidebar]')
    // Search opens on demand (#783); Escape closes it, clears the filter and returns the focus.
    expect(side.find('input[role="combobox"]').exists()).toBe(false)
    const search = side.get('[data-search-toggle]')
    await search.trigger('click')
    await flushPromises()
    await side.get('input[role="combobox"]').setValue('abc')
    await side.get('input[role="combobox"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(side.find('input[role="combobox"]').exists()).toBe(false)
    expect(document.activeElement).toBe(search.element)
    await search.trigger('click')
    await flushPromises()
    expect(side.get('input[role="combobox"]').element.value).toBe('')
    const account = side.get('[data-side-account]')
    expect(account.get('[data-account-menu]').text()).toContain('alice')
    // Usage & cost is a row of the navigation, once; Connections is in Settings (#826).
    expect(side.findAll('[data-nav]').map(b => b.attributes('data-nav'))).toEqual(['inbox', 'sessions', 'routines', 'skills', 'usage', 'guide'])
    expect(account.text()).not.toMatch(/usage/i)
    expect(account.text()).not.toContain('Getting started')
    expect(account.find('button[aria-label="Settings"]').exists()).toBe(true)
    expect(account.get('[data-sign-out]').text()).toBe('Sign out')
    await account.get('[data-sign-out]').trigger('click')
    expect(mocks.auth.logout).toHaveBeenCalled()
    await account.get('[data-open-profile]').trigger('click')
    expect(wrapper.get('[data-settings-stub]').text()).toBe('profile')
    wrapper.unmount()
  })

  it('keeps the main navigation, search, Settings and the account on a rail when the sidebar is collapsed', async () => {
    const wrapper = await app()
    expect(wrapper.find('[data-sidebar-rail]').exists()).toBe(false)
    await wrapper.get('[data-sidebar-collapse]').trigger('click')
    const rail = wrapper.get('[data-sidebar-rail]')
    expect(rail.findAll('button:not(.item)').map(b => b.attributes('aria-label'))).toEqual(['Show sidebar', 'New task', 'Find a session', 'Inbox', 'All sessions', 'Routines', 'Skills', 'Usage & cost', 'Getting started', 'Settings', 'Account — alice'])
    expect(rail.findAll('.item').map(b => b.text())).toEqual(['Profile', 'Sign out'])
    // The search on the rail brings the sidebar back and puts the cursor in its search box.
    await rail.get('[data-rail-search]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.shell').classes()).not.toContain('side-collapsed')
    expect(document.activeElement).toBe(wrapper.get('[data-sidebar] input[role="combobox"]').element)
    wrapper.unmount()
  })

  it('opens the sidebar for Ctrl+K even while it is collapsed', async () => {
    const wrapper = await app()
    await wrapper.get('[data-sidebar-collapse]').trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
    await flushPromises()
    expect(wrapper.get('.shell').classes()).not.toContain('side-collapsed')
    expect(document.activeElement).toBe(wrapper.get('[data-sidebar] input[role="combobox"]').element)
    wrapper.unmount()
  })

  it('lets the session bar open the phone navigation and show the title while the sidebar is collapsed', async () => {
    const wrapper = await app('/s/s1')
    const view = wrapper.get('[data-terminal-stub]')
    expect(view.attributes('data-show-title')).toBe('false')
    await wrapper.get('[data-stub-nav]').trigger('click')
    expect(wrapper.get('.shell').classes()).toContain('mobile-navigation-open')
    expect(wrapper.get('[data-terminal-stub]').attributes('data-navigation-open')).toBe('true')
    await wrapper.get('[data-sidebar-collapse]').trigger('click')
    expect(wrapper.get('[data-terminal-stub]').attributes('data-show-title')).toBe('true')
    wrapper.unmount()
  })

  it('opens the navigation drawer from the phone bar on pages without a session, and closes it on Escape or navigation (S7)', async () => {
    asPhone()
    const wrapper = await app()
    const toggle = wrapper.get('[data-phone-bar] [data-navigation-toggle]')
    expect(toggle.text()).toContain('Inbox')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    toggle.element.focus()
    await toggle.trigger('click')
    await flushPromises()
    expect(wrapper.get('.shell').classes()).toContain('mobile-navigation-open')
    expect(wrapper.find('[data-navigation-scrim]').exists()).toBe(true)
    // A dialog over the page: focus inside, the page behind it out of reach, focus back on Escape.
    expect(wrapper.get('[data-sidebar]').attributes('role')).toBe('dialog')
    expect(document.activeElement).toBe(wrapper.get('[data-drawer-close-nav]').element)
    expect(wrapper.get('.main').element.inert).toBe(true)
    await wrapper.get('[data-sidebar]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.get('.shell').classes()).not.toContain('mobile-navigation-open')
    expect(wrapper.get('.main').element.inert).toBe(false)
    expect(document.activeElement).toBe(toggle.element)
    await toggle.trigger('click')
    await wrapper.get('[data-side-account] button[aria-label="Settings"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.shell').classes()).not.toContain('mobile-navigation-open')
    expect(wrapper.get('[data-phone-bar]').text()).toContain('Settings')
    wrapper.unmount()
  })
})
