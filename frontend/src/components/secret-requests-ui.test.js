// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SecretRequestCard from './SecretRequestCard.vue'
import SecretsPane from './SecretsPane.vue'
import ProgressWarning from './ProgressWarning.vue'
import { provideProgressWarnings } from '../lib/progress-warning.js'

// The owner's side of secret_request (docs/session-secrets.md): the session shows what its agent
// asked for, the link opens the pre-filled form, and saving there gives the secret to that session.
const mocks = vi.hoisted(() => ({
  api: {
    listSecrets: vi.fn(), upsertSecret: vi.fn(), listSecretRequests: vi.fn(), getSecretRequest: vi.fn(), secretRequestHistory: vi.fn(),
    provideSecretRequest: vi.fn(), refuseSecretRequest: vi.fn(), pauseSession: vi.fn(), resumeSession: vi.fn(), applySessionResources: vi.fn()
  }
}))
vi.mock('../api.js', () => ({ api: mocks.api }))

const request = { id: 'r1', sessionId: 's1', sessionTitle: 'Deploy bot', name: 'SENTRY_DSN', delivery: 'env', purpose: 'error reporting', status: 'pending' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.api.listSecrets.mockResolvedValue([])
  mocks.api.listSecretRequests.mockResolvedValue([request])
  mocks.api.getSecretRequest.mockResolvedValue(request)
  // The record holds the open ones too, and is what the card reads.
  mocks.api.secretRequestHistory.mockImplementation(id => mocks.api.listSecretRequests(id))
  localStorage.clear()
  mocks.api.upsertSecret.mockResolvedValue({ id: 'sec1', name: 'SENTRY_DSN', delivery: 'env' })
  mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'sec1', name: 'SENTRY_DSN', delivery: 'env', restartRequired: true })
  mocks.api.refuseSecretRequest.mockResolvedValue(null)
  mocks.api.pauseSession.mockResolvedValue({})
  mocks.api.resumeSession.mockResolvedValue({})
})
afterEach(() => window.history.replaceState(null, '', '/'))

describe('answering in the session (#827)', () => {
  const session = { id: 's1', mode: 'Interactive', phase: 'Running' }
  const card = async (props = {}) => { const w = mount(SecretRequestCard, { attachTo: document.body, props: { session, ...props } }); await flushPromises(); return w }
  const VALUE = 'https://key@sentry.example.com/1'

  it('stores and grants in one call, empties the field and offers the restart a variable needs', async () => {
    const wrapper = await card()
    expect(mocks.api.listSecretRequests).toHaveBeenCalledWith('s1')
    expect(wrapper.text()).toContain('SENTRY_DSN')
    expect(wrapper.text()).toContain('error reporting')
    expect(wrapper.get('[data-secret-news]').text()).toBe('The agent asks for the secret SENTRY_DSN')
    expect(wrapper.emitted('open').at(-1)).toEqual([1])
    const field = wrapper.get('[data-secret-request-value]')
    expect(field.attributes('type')).toBe('password')
    expect(wrapper.get('[data-secret-request-save]').attributes('disabled')).toBeDefined()
    await field.setValue(VALUE)
    field.element.focus()
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', { id: undefined, name: 'SENTRY_DSN', delivery: 'env', value: VALUE, description: 'error reporting' })
    expect(wrapper.find('[data-secret-request]').exists()).toBe(false)
    expect(document.body.innerHTML).not.toContain('sentry.example.com')
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('sentry.example.com')
    expect(document.activeElement).toBe(wrapper.get('[data-secret-outcome]').element)
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('at its next start')
    await wrapper.get('[data-secret-restart]').trigger('click')
    expect(mocks.api.applySessionResources).not.toHaveBeenCalled()
    await wrapper.get('[data-secret-restart]').trigger('click')
    await flushPromises()
    expect(mocks.api.applySessionResources).toHaveBeenCalledWith('s1')
    wrapper.unmount()
  })

  it('takes a file over several lines and needs no restart for it', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([{ ...request, name: 'deploy.key', delivery: 'file' }])
    mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'sec1', name: 'deploy.key', delivery: 'file', restartRequired: false })
    const wrapper = await card()
    expect(wrapper.get('[data-secret-request-value]').element.tagName).toBe('TEXTAREA')
    await wrapper.get('[data-secret-request-value]').setValue('line 1\nline 2\n')
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest.mock.calls[0][1].value).toBe('line 1\nline 2\n')
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('~/.secrets/deploy.key')
    expect(wrapper.find('[data-secret-restart]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps the entry when the hub refuses it, and does not send one that is too large', async () => {
    mocks.api.provideSecretRequest.mockRejectedValue(Object.assign(new Error('reserved name'), { status: 400 }))
    const wrapper = await card()
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-secret-request-error]').text()).toBe('reserved name')
    expect(wrapper.get('[data-secret-request-value]').element.value).toBe(VALUE)
    await wrapper.get('[data-secret-request-value]').setValue('x'.repeat(16 * 1024 + 1))
    await wrapper.get('[data-secret-request]').trigger('submit')
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('replaces a stored secret only by a choice that names it, also when the list comes late', async () => {
    let arrive
    mocks.api.listSecrets.mockReturnValue(new Promise(resolve => { arrive = resolve }))
    const wrapper = await card()
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    arrive([{ id: 'a', name: 'SENTRY_DSN', delivery: 'env', description: 'Entered by bob' }, { id: 'b', name: 'SENTRY_DSN', delivery: 'env', description: 'mine' }])
    await flushPromises()
    expect(wrapper.findAll('[data-secret-request-source]').map(e => e.text())).toEqual(['Stored: Entered by bob', 'Stored: mine'])
    // Typed before the list was there, sent after: still a new secret.
    mocks.api.provideSecretRequest.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 502 }))
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenLastCalledWith('r1', expect.objectContaining({ id: undefined, value: VALUE }))
    await wrapper.get('[data-secret-request-replace]').setValue('b')
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenLastCalledWith('r1', expect.objectContaining({ id: 'b', value: VALUE, description: 'mine' }))
    wrapper.unmount()
  })

  it('describes each field with its own name, purpose, place and size, a file too', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([request, { ...request, id: 'r2', name: 'deploy.key', delivery: 'file', purpose: 'for the build server' }])
    const wrapper = await card()
    const described = wrapper.findAll('[data-secret-request-value]').map(f => f.attributes('aria-describedby').split(' ').map(id => document.getElementById(id).textContent).join(' | '))
    expect(described[0]).toContain('SENTRY_DSN · 1 of 2 | error reporting | Goes to your secrets')
    expect(described[1]).toContain('deploy.key · 2 of 2 | for the build server | Goes to your secrets')
    expect(described[1]).toContain('~/.secrets/deploy.key')
    expect(described[1]).toContain('16')
    wrapper.unmount()
  })

  it('keeps the entry while somebody else’s is being delivered', async () => {
    mocks.api.provideSecretRequest.mockRejectedValue(Object.assign(new Error('request_busy'), { status: 409, body: { error: 'request_busy', status: 'pending', answeredBy: 'bob' } }))
    const wrapper = await card()
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-secret-request-error]').text()).toBe('bob is entering it right now. Your entry is still here.')
    expect(wrapper.get('[data-secret-request-value]').element.value).toBe(VALUE)
    wrapper.unmount()
  })

  it('gives a stored secret without its value', async () => {
    mocks.api.listSecrets.mockResolvedValue([{ id: 'old', name: 'SENTRY_DSN', delivery: 'env', description: 'mine' }])
    const wrapper = await card()
    await wrapper.get('[data-secret-request-stored]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', { id: 'old', name: 'SENTRY_DSN', delivery: 'env', value: null, description: 'mine' })
    wrapper.unmount()
  })

  it('refuses, and hands the focus on', async () => {
    const wrapper = await card()
    const refuse = wrapper.get('[data-secret-request-refuse]')
    refuse.element.focus()
    await refuse.trigger('click')
    await flushPromises()
    expect(mocks.api.refuseSecretRequest).toHaveBeenCalledWith('r1')
    expect(wrapper.find('[data-secret-request]').exists()).toBe(false)
    expect(wrapper.emitted('done')).toHaveLength(1)
    expect(wrapper.emitted('open').at(-1)).toEqual([0])
    wrapper.unmount()
  })

  it('says that a request closed elsewhere did not save what was typed, and forgets it', async () => {
    vi.useFakeTimers()
    const wrapper = await card()
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    mocks.api.listSecretRequests.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await flushPromises()
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('was not saved')
    expect(document.body.innerHTML).not.toContain('sentry.example.com')
    wrapper.unmount()
  })

  const fails = (status, body) => mocks.api.provideSecretRequest.mockRejectedValue(Object.assign(new Error(body.error), { status, body }))
  const send = async wrapper => {
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
  }

  it('does not promise that a late entry never arrived, and says when it is out of the session', async () => {
    vi.useFakeTimers()
    const wrapper = await card()
    fails(409, { error: 'request_closed', status: 'expired', cleanup: 'pending', replaced: true })
    const row = { ...request, status: 'expired', cleanupPending: true }
    mocks.api.secretRequestHistory.mockResolvedValue([row])
    await send(wrapper)
    const text = () => wrapper.get('[data-secret-outcome]').text()
    expect(text()).toContain('The stored secret may have its new value already')
    expect(text()).toContain('Your entry can still be in this session; it is being removed.')
    expect(text()).not.toContain('not saved')
    await vi.advanceTimersByTimeAsync(5000)
    expect(text()).toContain('it is being removed')
    mocks.api.secretRequestHistory.mockResolvedValue([{ ...row, cleanupPending: false }])
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    expect(text()).toContain('it has been removed')
    wrapper.unmount()
  })

  it('says what a failed delivery left behind, and keeps the entry', async () => {
    const wrapper = await card()
    fails(503, { error: 'secret_not_delivered', cleanup: 'pending', replaced: false })
    await send(wrapper)
    expect(wrapper.get('[data-secret-request-error]').text()).toBe('The hub could not deliver it. Your entry can still be in this session; it is being removed. Try again in a few minutes. Your entry is still here.')
    fails(503, { error: 'secret_not_delivered', cleanup: 'done', replaced: false })
    await send(wrapper)
    expect(wrapper.get('[data-secret-request-error]').text()).toBe('The hub could not deliver it. Try again. Your entry is still here.')
    expect(wrapper.get('[data-secret-request-value]').element.value).toBe(VALUE)
    wrapper.unmount()
  })

  it('says that the stored secret has its new value when the hub refuses the grant after that', async () => {
    const wrapper = await card()
    fails(400, { error: 'Two secrets would both be SENTRY_DSN.', cleanup: 'done', replaced: true })
    await send(wrapper)
    expect(wrapper.get('[data-secret-request-error]').text()).toBe('Two secrets would both be SENTRY_DSN. The stored secret may have its new value already, also in other sessions that use it. Your entry is still here.')
    wrapper.unmount()
  })

  it('has a closed request in the record as soon as its message is dismissed', async () => {
    const wrapper = await card()
    fails(409, { error: 'request_closed', status: 'provided', answeredBy: 'bob' })
    mocks.api.secretRequestHistory.mockResolvedValue([{ ...request, status: 'provided', answeredBy: 'bob', resolvedAt: new Date().toISOString() }])
    await send(wrapper)
    await wrapper.vm.refresh()
    await flushPromises()
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('bob entered the secret SENTRY_DSN')
    // Said once: neither as a notice nor in the record next to it.
    expect(wrapper.find('[data-secret-notice]').exists()).toBe(false)
    expect(wrapper.find('[data-secret-earlier]').exists()).toBe(false)
    await wrapper.get('[data-secret-outcome-close]').trigger('click')
    expect(wrapper.find('[data-secret-notice]').exists()).toBe(false)
    expect(wrapper.emitted('past').at(-1)).toEqual([1])
    await wrapper.vm.showRecord()
    expect(wrapper.findAll('[data-secret-earlier] li').map(e => e.text().split(' ·')[0])).toEqual(['SENTRY_DSN: entered by bob'])
    wrapper.unmount()
  })

  it('is unsure about an entry whose connection broke, once the request is closed', async () => {
    vi.useFakeTimers()
    const wrapper = await card()
    mocks.api.provideSecretRequest.mockRejectedValue(new TypeError('Failed to fetch'))
    await send(wrapper)
    mocks.api.secretRequestHistory.mockResolvedValue([{ ...request, status: 'expired' }])
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('it may have arrived')
    wrapper.unmount()
  })

  it('leaves the focus where the person went while the hub was working', async () => {
    const other = document.body.appendChild(document.createElement('textarea')), wrapper = await card()
    let answer
    mocks.api.provideSecretRequest.mockReturnValue(new Promise(resolve => { answer = resolve }))
    wrapper.get('[data-secret-request-value]').element.focus()
    await send(wrapper)
    other.focus()
    answer({ secretId: 'sec1', name: 'SENTRY_DSN', delivery: 'env', restartRequired: false })
    await flushPromises()
    expect(wrapper.find('[data-secret-outcome]').exists()).toBe(true)
    expect(document.activeElement).toBe(other)
    wrapper.unmount(); other.remove()
  })

  it('opens the record from the session’s menu when nothing else is shown, and closes it', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([{ ...request, status: 'expired', cleanupPending: true, resolvedAt: null }])
    const wrapper = await card()
    expect(wrapper.emitted('past').at(-1)).toEqual([1])
    expect(wrapper.find('[data-secret-earlier]').exists()).toBe(false)
    await wrapper.vm.showRecord()
    expect(wrapper.get('[data-secret-earlier]').element.open).toBe(true)
    expect(wrapper.get('[data-secret-earlier]').text()).toContain('a late entry is still being removed from the session')
    expect(document.activeElement.tagName).toBe('SUMMARY')
    await wrapper.get('[data-secret-record-close]').trigger('click')
    expect(wrapper.find('[data-secret-earlier]').exists()).toBe(false)
    expect(wrapper.emitted('done')).toHaveLength(1)
    wrapper.unmount()
  })

  it('never carries an entry into another session', async () => {
    const wrapper = await card()
    await wrapper.get('[data-secret-request-value]').setValue(VALUE)
    await wrapper.setProps({ session: { ...session, id: 's2' } })
    await flushPromises()
    expect(mocks.api.listSecretRequests).toHaveBeenLastCalledWith('s2')
    expect(wrapper.get('[data-secret-request-value]').element.value).toBe('')
    wrapper.unmount()
  })
})

describe('in a shared session (#827)', () => {
  const shared = accessRole => ({ id: 's1', mode: 'Interactive', phase: 'Running', accessRole })
  const card = async session => { const w = mount(SecretRequestCard, { attachTo: document.body, props: { session } }); await flushPromises(); return w }

  it('lets a collaborator enter a value, without the owner’s stored secrets, Settings or the restart', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([{ ...request, owner: 'alice', canAnswer: true }])
    const wrapper = await card(shared('Collaborator'))
    expect(mocks.api.listSecrets).not.toHaveBeenCalled()
    expect(wrapper.find('[data-secret-request-add]').exists()).toBe(false)
    expect(wrapper.text()).toContain('alice’s secrets')
    expect(wrapper.text()).toContain('alice sees that you entered it')
    await wrapper.get('[data-secret-request-value]').setValue('typed')
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', expect.objectContaining({ id: undefined, value: 'typed' }))
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('once the owner restarts the session')
    expect(wrapper.find('[data-secret-restart]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows a viewer that a secret is waiting and who can enter it, with nothing to press', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([{ ...request, owner: 'alice', canAnswer: false }])
    const wrapper = await card(shared('Viewer'))
    expect(wrapper.text()).toContain('The agent waits for the secret SENTRY_DSN')
    expect(wrapper.get('[data-secret-request-watching]').text()).toBe('alice or a collaborator can enter it.')
    expect(wrapper.findAll('input, textarea, button, a')).toHaveLength(0)
    expect(wrapper.emitted('open').at(-1)).toEqual([0])
    wrapper.unmount()
  })

  it('tells the others who answered', async () => {
    vi.useFakeTimers()
    const wrapper = await card(shared('Owner'))
    await wrapper.get('[data-secret-request-value]').setValue('half typed')
    wrapper.get('[data-secret-request-value]').element.focus()
    mocks.api.secretRequestHistory.mockResolvedValue([{ ...request, status: 'provided', answeredBy: 'bob' }])
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await flushPromises()
    expect(mocks.api.secretRequestHistory).toHaveBeenCalledWith('s1')
    expect(wrapper.get('[data-secret-outcome]').text()).toContain('bob entered the secret SENTRY_DSN. What you typed was not saved.')
    // The field went away under the focus; it is not left on the page.
    expect(document.activeElement).toBe(wrapper.get('[data-secret-outcome]').element)
    expect(wrapper.get('[data-secret-news]').text()).toBe('bob entered the secret SENTRY_DSN')
    wrapper.unmount()
  })

  it('leaves a focus elsewhere alone when somebody else answers', async () => {
    vi.useFakeTimers()
    const other = document.body.appendChild(document.createElement('textarea'))
    const wrapper = await card(shared('Owner'))
    other.focus()
    mocks.api.secretRequestHistory.mockResolvedValue([{ ...request, status: 'refused', answeredBy: 'bob', resolvedAt: new Date().toISOString() }])
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await flushPromises()
    expect(document.activeElement).toBe(other)
    expect(wrapper.get('[data-secret-notice]').text()).toContain('bob refused the secret SENTRY_DSN')
    wrapper.unmount(); other.remove()
  })

  it('tells on opening what others answered meanwhile, refusals too, until it is closed', async () => {
    const ago = hours => new Date(Date.now() - hours * 3600e3).toISOString()
    mocks.api.secretRequestHistory.mockResolvedValue([
      { ...request, id: 'a', name: 'A', status: 'provided', answeredBy: 'bob', resolvedAt: ago(1) },
      { ...request, id: 'b', name: 'B', status: 'refused', answeredBy: 'carol', resolvedAt: ago(2) },
      { ...request, id: 'c', name: 'C', status: 'provided', answeredBy: 'bob', resolvedAt: ago(48) },
      { ...request, id: 'd', name: 'D', status: 'expired', answeredBy: null, resolvedAt: ago(3) }])
    const first = await card(shared('Owner'))
    expect(first.findAll('[data-secret-notice]').map(e => e.text().split(' ·')[0])).toEqual(['bob entered the secret A', 'carol refused the secret B'])
    expect(first.get('[data-secret-earlier]').text()).toContain('C: entered by bob')
    expect(first.get('[data-secret-earlier]').text()).toContain('D: nobody answered in time')
    await first.get('[data-secret-notices-close]').trigger('click')
    expect(first.find('[data-secret-notices]').exists()).toBe(false)
    first.unmount()
    const again = await card(shared('Owner'))
    expect(again.find('[data-secret-notices]').exists()).toBe(false)
    again.unmount()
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
    await wrapper.get('[data-secret-use-stored]').trigger('click')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', expect.objectContaining({ id: 'old', name: 'SENTRY_DSN', value: null }))
  })

  it('starts with a new secret, says what a new value would replace, and keeps what was typed', async () => {
    mocks.api.listSecrets.mockResolvedValue([{ id: 'old', name: 'SENTRY_DSN', delivery: 'env', description: 'Entered by bob' }])
    const wrapper = mount(SecretsPane)
    await flushPromises()
    await wrapper.get('[data-secret-request-answer]').trigger('click')
    expect(wrapper.find('[data-secret-replaces]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Already stored: Entered by bob')
    await wrapper.get('[data-secret-value]').setValue('mine')
    await wrapper.get('[data-secret-use-stored]').trigger('click')
    expect(wrapper.get('[data-secret-replaces]').text()).toContain('a new value replaces it wherever it is used')
    expect(wrapper.get('[data-secret-value]').element.value).toBe('mine')
    expect(wrapper.get('[data-secret-description]').element.value).toBe('Entered by bob')
    await wrapper.get('[data-secret-separate]').trigger('click')
    expect(wrapper.get('[data-secret-value]').element.value).toBe('mine')
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', expect.objectContaining({ id: undefined, value: 'mine', description: 'error reporting' }))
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

describe('a request to sign in to a website (#958)', () => {
  const site = 'https://signin.example', asked = { ...request, name: 'shop-login', delivery: 'browser', purpose: null, site }
  const web = { id: 'web', name: 'shop-login', delivery: 'browser', description: 'Shop', sites: ['https://signln.example'] }
  const card = async (session = {}) => { const w = mount(SecretRequestCard, { attachTo: document.body, props: { session: { id: 's1', mode: 'Interactive', phase: 'Running', ...session } } }); await flushPromises(); return w }
  beforeEach(() => {
    mocks.api.listSecretRequests.mockResolvedValue([asked])
    mocks.api.getSecretRequest.mockResolvedValue(asked)
    mocks.api.provideSecretRequest.mockResolvedValue({ secretId: 'web', name: 'shop-login', delivery: 'browser', restartRequired: false })
  })

  it('names the website and what allowing it means, and stores the value for that website only', async () => {
    const wrapper = await card()
    expect(wrapper.get('[data-secret-request-site]').text()).toContain(site)
    expect(wrapper.text()).toContain('AgentHub types it only on these exact https addresses.')
    expect(wrapper.text()).toContain('So can a screenshot, if the site shows it inside an image')
    expect(wrapper.text()).toContain('Direct access on port 9222 turns off.')
    expect(wrapper.text()).not.toContain('$shop-login')
    await wrapper.get('[data-secret-request-value]').setValue('synthetic value 1')
    await wrapper.get('[data-secret-request]').trigger('submit')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', { id: undefined, name: 'shop-login', delivery: 'browser', value: 'synthetic value 1', description: null, sites: [site], anyField: false })
    expect(wrapper.get('[data-secret-outcome]').text()).toContain(`types it on ${site}`)
    wrapper.unmount()
  })

  it('says that a stored secret is not allowed there, that the address looks alike, and adds it only by name', async () => {
    mocks.api.listSecrets.mockResolvedValue([web])
    const wrapper = await card()
    expect(wrapper.get('[data-secret-request-warning]').text()).toBe('This looks like https://signln.example, but it is a different website.')
    expect(wrapper.get('[data-secret-request-source]').text()).toContain('Not allowed on this website. Allowed on https://signln.example')
    const button = wrapper.get('[data-secret-request-stored]')
    expect(button.text()).toBe('Allow this website and use it')
    await button.trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest).toHaveBeenCalledWith('r1', { id: 'web', name: 'shop-login', delivery: 'browser', value: null, description: 'Shop', sites: ['https://signln.example', site] })
    wrapper.unmount()
  })

  it('says in the action area what the button allows, for each choice', async () => {
    mocks.api.listSecrets.mockResolvedValue([web, { ...web, id: 'ok', sites: [site] }])
    const wrapper = await card()
    const says = () => wrapper.get('.foot [data-secret-request-allows]').text().replace(/\s+/g, ' ')
    const save = wrapper.get('[data-secret-request-save]')
    expect(says()).toBe(`Saves shop-login for this session only. Allows ${site} Check this address.`)
    expect(save.attributes('aria-describedby')).toBe(wrapper.get('[data-secret-request-allows]').attributes('id'))
    await wrapper.get('[data-secret-request-any-field]').setValue(true)
    expect(says()).toContain('also in normal text fields')
    await wrapper.get('[data-secret-request-replace]').setValue('web')
    expect(says()).toContain(`Replaces shop-login in every session that uses it. Allows ${site}`)
    expect(says()).not.toContain('normal text fields')
    await wrapper.get('[data-secret-request-replace]').setValue('ok')
    expect(says()).toContain(`Already allowed on ${site}`)
    expect(save.text()).toBe('Replace the value')
  })

  it('changes no websites when the stored secret is allowed there already', async () => {
    mocks.api.listSecrets.mockResolvedValue([{ ...web, sites: [site] }])
    const wrapper = await card()
    expect(wrapper.get('[data-secret-request-stored]').text()).toBe('Use the stored one')
    await wrapper.get('[data-secret-request-stored]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest.mock.calls[0][1]).not.toHaveProperty('sites')
    wrapper.unmount()
  })

  it('offers a collaborator the website asked for and nothing else', async () => {
    mocks.api.listSecretRequests.mockResolvedValue([{ ...asked, canAnswer: true, owner: 'alice' }])
    const wrapper = await card({ accessRole: 'Collaborator' })
    expect(wrapper.get('[data-secret-request-site]').text()).toContain(site)
    expect(wrapper.find('[data-secret-request-any-field]').exists()).toBe(false)
    expect(wrapper.find('[data-secret-request-stored]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens the form in Settings with the delivery and the website, and leaves the others to choose', async () => {
    window.history.replaceState(null, '', '/settings/secrets?request=r1')
    mocks.api.listSecrets.mockResolvedValue([web])
    const wrapper = mount(SecretsPane, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.get('[data-secret-site-warning]').text()).toContain('looks like https://signln.example')
    expect(wrapper.get('[data-secret-delivery]').element.value).toBe('browser')
    expect(wrapper.get('[data-secret-sites]').element.value).toBe(site)
    expect(wrapper.findAll('[data-secret-delivery] option')).toHaveLength(3)
    await wrapper.get('[data-secret-value]').setValue('synthetic value 1')
    await wrapper.get('[data-secret-sites]').setValue('')
    expect(wrapper.get('[data-secret-save]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-secret-sites]').setValue(site)
    await wrapper.get('[data-secret-save]').trigger('click')
    await flushPromises()
    expect(mocks.api.provideSecretRequest.mock.calls[0][1]).toMatchObject({ delivery: 'browser', sites: [site], anyField: false })
    wrapper.unmount()
  })
})
