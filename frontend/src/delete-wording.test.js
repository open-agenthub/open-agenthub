// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import App from './App.vue'
import AutoDeleteCard from './components/AutoDeleteCard.vue'
import { autoDeleteForm } from './lib/expiry.js'

const mocks = vi.hoisted(() => ({
  api: { listSessions: vi.fn().mockResolvedValue([]), listProjects: vi.fn().mockResolvedValue([]), adminAccess: vi.fn().mockResolvedValue({ isAdmin: false }), deleteSession: vi.fn() },
  auth: { enabled: false, isAuthenticated: true, user: 'tester' }, config: { version: 'dev' }
}))
vi.mock('./api.js', () => mocks)
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

// Deleting a session removes its state, transcript and files from object storage
// (docs/session-storage-deletion.md). Both places said the opposite, and someone could have deleted
// a session trusting that its files stay.
describe('what deleting a session says', () => {
  it('names the conversation and files in the confirmation, and deletes nothing when declined', async () => {
    const confirm = vi.fn().mockReturnValue(false)
    vi.stubGlobal('confirm', confirm)
    const wrapper = mount(App, { global: { stubs: { ProjectSidebar: { emits: ['remove'], template: '<button data-remove @click="$emit(\'remove\', \'s1\')">x</button>' }, HomeView: true, SettingsView: true } } })
    await flushPromises()
    await wrapper.get('[data-remove]').trigger('click')
    expect(confirm.mock.calls[0][0]).toContain('conversation and files are deleted')
    expect(confirm.mock.calls[0][0]).not.toMatch(/kept/)
    expect(mocks.api.deleteSession).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('says the same where auto-delete is set', () => {
    const text = mount(AutoDeleteCard, { props: { modelValue: { ...autoDeleteForm(null), enabled: true }, scheduled: false } }).text()
    expect(text).toContain('The conversation and files are deleted with the session.')
    expect(text).not.toMatch(/kept/)
  })
})
