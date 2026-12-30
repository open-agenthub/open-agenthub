// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SecretRequestBanner from './SecretRequestBanner.vue'
import SecretsPane from './SecretsPane.vue'
import ProgressWarning from './ProgressWarning.vue'
import { provideProgressWarnings } from '../lib/progress-warning.js'

// The owner's side of secret_request (docs/session-secrets.md): the session shows what its agent
// asked for, the link opens the pre-filled form, and saving there gives the secret to that session.
const mocks = vi.hoisted(() => ({
  api: {
    listSecrets: vi.fn(), upsertSecret: vi.fn(), listSecretRequests: vi.fn(), getSecretRequest: vi.fn(),
    provideSecretRequest: vi.fn(), refuseSecretRequest: vi.fn(), pauseSession: vi.fn(), resumeSession: vi.fn()
  }
}))
vi.mock('../api.js', () => ({ api: mocks.api }))

const request = { id: 'r1', sessionId: 's1', sessionTitle: 'Deploy bot', name: 'SENTRY_DSN', delivery: 'env', purpose: 'error reporting', status: 'pending' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.api.listSecrets.mockResolvedValue([])
  mocks.api.listSecretRequests.mockResolvedValue([request])
  mocks.api.getSecretRequest.mockResolvedValue(request)
  mocks.api.upsertSecret.mockResolvedValue({ id: 'sec1', name: 'SENTRY_DSN', delivery: 'env' })
  mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'sec1', name: 'SENTRY_DSN', delivery: 'env', restartRequired: true })
  mocks.api.refuseSecretRequest.mockResolvedValue(null)
  mocks.api.pauseSession.mockResolvedValue({})
  mocks.api.resumeSession.mockResolvedValue({})
})
afterEach(() => window.history.replaceState(null, '', '/'))

describe('the session shows what its agent asked for', () => {
  it('links to the pre-filled form and can refuse', async () => {
    const wrapper = mount(SecretRequestBanner, { props: { sessionId: 's1' } })
    await flushPromises()
    expect(mocks.api.listSecretRequests).toHaveBeenCalledWith('s1')
    expect(wrapper.text()).toContain('SENTRY_DSN')
    expect(wrapper.text()).toContain('error reporting')
    expect(wrapper.get('[data-secret-request-add]').attributes('href')).toBe('/settings/secrets?request=r1')
    mocks.api.listSecretRequests.mockResolvedValue([])
    await wrapper.get('[data-secret-request-refuse]').trigger('click')
    await flushPromises()
    expect(mocks.api.refuseSecretRequest).toHaveBeenCalledWith('r1')
    expect(wrapper.find('[data-secret-request]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('answering in Settings → Secrets', () => {
  it('opens the form from the link, gives the saved secret to the session and drops the link', async () => {
    window.history.replaceState(null, '', '/settings/secrets?request=r1')
    const wrapper = mount(SecretsPane)
    await flushPromises()
    expect(wrapper.get('[data-secret-answering]').text()).toContain('Deploy bot')
    expect(wrapper.get('[data-secret-name]').element.value).toBe('SENTRY_DSN')
    expect(wrapper.get('[data-secret-description]').element.value).toBe('error reporting')
    await wrapper.get('[data-secret-value]').setValue('https://key@sentry.example.com/1')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()

    // One call stores and grants; a separate store would leave the value behind on a refusal.
    expect(mocks.api.upsertSecret).not.toHaveBeenCalled()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', expect.objectContaining({ name: 'SENTRY_DSN', delivery: 'env', value: 'https://key@sentry.example.com/1' }))
    expect(window.location.search).toBe('')
    expect(wrapper.get('[data-secret-granted]').text()).toContain('from its next start')
    expect(wrapper.html()).not.toContain('sentry.example.com/1')

    // A variable needs a new container; the restart is the owner's, in two steps.
    await wrapper.get('[data-secret-restart]').trigger('click')
    expect(mocks.api.pauseSession).not.toHaveBeenCalled()
    await wrapper.get('[data-secret-restart]').trigger('click')
    await flushPromises()
    expect(mocks.api.pauseSession).toHaveBeenCalledWith('s1')
    expect(mocks.api.resumeSession).toHaveBeenCalledWith('s1')
  })

  // #330: the hub refusing the answer used to be shown inside the form that saving had just closed.
  it('keeps the form open with the error and the value when the answer is refused, for a retry', async () => {
    window.history.replaceState(null, '', '/settings/secrets?request=r1')
    mocks.api.provideSecretRequest.mockRejectedValue(new Error('secret_not_allowed'))
    const wrapper = mount(SecretsPane)
    await flushPromises()
    await wrapper.get('[data-secret-value]').setValue('https://key@sentry.example.com/1')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-secret-error]').text()).toContain('secret_not_allowed')
    expect(wrapper.find('[data-secret-answering]').exists()).toBe(true)
    expect(wrapper.get('[data-secret-value]').element.value).toBe('https://key@sentry.example.com/1')
    expect(wrapper.find('[data-secret-granted]').exists()).toBe(false)
    expect(mocks.api.upsertSecret).not.toHaveBeenCalled()
    expect(window.location.search).toBe('?request=r1')

    mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'sec1', name: 'SENTRY_DSN', delivery: 'env', restartRequired: false })
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-secret-form]').exists()).toBe(false)
    expect(wrapper.find('[data-secret-granted]').exists()).toBe(true)
    expect(wrapper.html()).not.toContain('sentry.example.com/1')
  })

  it('answers with an existing secret without retyping it', async () => {
    mocks.api.listSecrets.mockResolvedValue([{ id: 'old', name: 'SENTRY_DSN', delivery: 'env', description: null }])
    mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'old', name: 'SENTRY_DSN', delivery: 'env', restartRequired: false })
    const wrapper = mount(SecretsPane)
    await flushPromises()
    await wrapper.get('[data-secret-request-answer]').trigger('click')
    expect(wrapper.get('[data-secret-name]').element.value).toBe('SENTRY_DSN')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', expect.objectContaining({ id: 'old', name: 'SENTRY_DSN', value: null }))
  })

  it('says so when the link points at a request that is already closed', async () => {
    window.history.replaceState(null, '', '/settings/secrets?request=r9')
    mocks.api.listSecretRequests.mockResolvedValue([])
    mocks.api.getSecretRequest.mockResolvedValue({ ...request, id: 'r9', status: 'expired' })
    const wrapper = mount(SecretsPane)
    await flushPromises()
    expect(wrapper.get('[data-secret-load-error]').text()).toContain('already been answered')
    expect(wrapper.find('[data-secret-form]').exists()).toBe(false)
  })
})

describe('restarting after a grant when the runtime cannot confirm a save', () => {
  const refusal = version => Object.assign(new Error('raw'), { code: 'save_confirmation_required', version,
    legacy: true, reason: 'Cannot confirm a save.', saved: new Date().toISOString() })
  async function restart() {
    window.history.replaceState(null, '', '/settings/secrets?request=r1')
    const wrapper = mount({
      components: { ProgressWarning, SecretsPane },
      setup: () => ({ dialog: provideProgressWarnings().dialog }),
      template: '<ProgressWarning ref="dialog" /><SecretsPane />'
    }, { attachTo: document.body })
    await flushPromises()
    await wrapper.get('[data-secret-value]').setValue('value')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    mocks.api.pauseSession.mockRejectedValueOnce(refusal('v1'))
    await wrapper.get('[data-secret-restart]').trigger('click')
    await wrapper.get('[data-secret-restart]').trigger('click')
    await flushPromises()
    return wrapper
  }

  it('asks first, then restarts with the confirmed version', async () => {
    const wrapper = await restart()
    expect(wrapper.get('#progress-detail').text()).toContain('Cannot confirm a save.')
    expect(mocks.api.resumeSession).not.toHaveBeenCalled()
    await wrapper.findComponent(ProgressWarning).get('.primary').trigger('click')
    await flushPromises()
    expect(mocks.api.pauseSession.mock.calls).toEqual([['s1'], ['s1', 'v1']])
    expect(mocks.api.resumeSession).toHaveBeenCalledWith('s1')
    wrapper.unmount()
  })

  it('leaves the session running and the restart available when the owner declines', async () => {
    const wrapper = await restart()
    await wrapper.findComponent(ProgressWarning).get('.actions button').trigger('click')
    await flushPromises()
    expect(mocks.api.pauseSession).toHaveBeenCalledTimes(1)
    expect(mocks.api.resumeSession).not.toHaveBeenCalled()
    expect(wrapper.get('[data-secret-restart]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('says that the session is paused when it cannot be started again, and retries only the start', async () => {
    mocks.api.resumeSession.mockRejectedValueOnce(new Error('No capacity.'))
    const wrapper = await restart()
    await wrapper.findComponent(ProgressWarning).get('.primary').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-secret-restart-error]').text()).toBe('The session is paused, but it could not be started again: No capacity.')
    expect(wrapper.get('[data-secret-restart]').text()).toBe('Start it again')
    await wrapper.get('[data-secret-restart]').trigger('click')
    await flushPromises()
    expect(mocks.api.pauseSession).toHaveBeenCalledTimes(2)
    expect(mocks.api.resumeSession).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-secret-restart-error]').exists()).toBe(false)
    expect(wrapper.get('[data-secret-granted]').text()).toContain('the session is restarting')
    wrapper.unmount()
  })

  it('shows why pausing failed', async () => {
    const wrapper = await restart()
    mocks.api.pauseSession.mockRejectedValueOnce(new Error('Storage is unavailable.'))
    await wrapper.findComponent(ProgressWarning).get('.primary').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-secret-restart-error]').text()).toBe('Storage is unavailable.')
    expect(wrapper.get('[data-secret-restart]').text()).toBe('Restart it now')
    expect(mocks.api.resumeSession).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
