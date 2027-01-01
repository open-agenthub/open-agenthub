// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ProviderAccountsPane from './ProviderAccountsPane.vue'
import AgentDecisionCard from './AgentDecisionCard.vue'
import { accountOptionLabel, availableAlternatives, defaultAccountId } from '../lib/agent.js'
import { accountValidity, endedDefaultNote, inOneYear, setupTokenMistake, setupTokenNote, startsLikeSetupToken } from '../lib/setup-token.js'

const api = vi.hoisted(() => ({
  listProviderAccounts: vi.fn(), updateProviderAccount: vi.fn(), deleteProviderAccount: vi.fn(),
  addSetupToken: vi.fn(), replaceSetupToken: vi.fn()
}))
vi.mock('../api.js', () => ({ api, config: {} }))

const TOKEN = 'sk-ant-oat01-' + 'made-up-'.repeat(8)
const signIn = { id: 'a1', label: 'Mara', email: 'mara@example.com', isDefault: true }
const token = { id: 'a2', label: 'Build server', kind: 'setup-token', expiresAt: '2027-12-01' }
const refused = { id: 'a3', label: 'Old laptop', kind: 'setup-token', needsLogin: true }
const now = new Date(2027, 10, 20, 23, 30).getTime()

beforeEach(() => {
  vi.clearAllMocks()
  api.listProviderAccounts.mockResolvedValue({ Claude: [signIn, token, refused] })
  api.deleteProviderAccount.mockResolvedValue(null)
})
async function pane() {
  const wrapper = mount(ProviderAccountsPane, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('what is said about a setup token', () => {
  it('warns in the last 30 days and counts calendar days', () => {
    expect(accountValidity(token, new Date(2027, 9, 31).getTime()).warn).toBe(false)
    expect(accountValidity(token, new Date(2027, 10, 1).getTime())).toMatchObject({ warn: true, text: expect.stringContaining('in 30 days') })
    expect(accountValidity(token, now).text).toContain('in 11 days')
    expect(accountValidity(token, new Date(2027, 10, 30, 12).getTime()).text).toContain('in 1 day,')
    expect(accountValidity(token, new Date(2027, 11, 1, 23).getTime()).text).toBe('Expires today')
    expect(accountValidity(token, new Date(2027, 11, 2).getTime()).text).toMatch(/^Expired on/)
    expect(accountValidity({ ...token, expiresAt: null }, now)).toEqual({ warn: false, text: 'No expiry date given' })
    expect(accountValidity(signIn, now)).toBe(null)
    expect(accountValidity({ ...signIn, needsLogin: true }, now).text).toContain('Sign in again')
  })
  it('names it in pickers, where it has no address', () => {
    expect(accountOptionLabel({ ...token, expiresAt: null })).toBe('Build server — setup token')
    expect(setupTokenNote(token, now)).toMatch(/^setup token, expires /)
    expect(setupTokenNote(refused, now)).toBe('setup token, no longer accepted')
  })
  it('passes over a refused token, but not over a refused sign-in', () => {
    expect(defaultAccountId([{ ...refused, isDefault: true }, token])).toBe('a2')
    expect(defaultAccountId([{ ...refused, isDefault: true }])).toBe('a3')
    expect(defaultAccountId([token, { ...signIn, needsLogin: true }])).toBe('a1')
    expect(availableAlternatives([signIn, token, refused], 'a1').map(a => a.id)).toEqual(['a2'])
  })
  it('says what an ended default means for new tasks', () => {
    const asDefault = { ...refused, isDefault: true }, ended = { ...token, isDefault: true }, later = new Date(2028, 0, 1).getTime()
    expect(endedDefaultNote(asDefault, [asDefault])).toBe('New tasks use this account.')
    expect(endedDefaultNote(asDefault, [asDefault, token])).toContain('another account')
    expect(endedDefaultNote(ended, [ended, signIn], later)).toBe('New tasks use this account.')
    expect([endedDefaultNote(ended, [ended], now), endedDefaultNote(refused, [refused])]).toEqual(['', ''])
  })
  it('tells an API key from a token, and says nothing while one is typed', () => {
    for (const text of ['', 'sk-', 'sk-ant-oat01-', TOKEN, TOKEN.slice(0, 30) + '\n  ' + TOKEN.slice(30)]) expect(setupTokenMistake(text)).toBe('')
    expect(setupTokenMistake('sk-ant-' + 'api03-made-up')).toContain('API key')
    expect(setupTokenMistake('hello')).toContain('not a setup token')
    expect([startsLikeSetupToken('sk-ant-oat01-'), startsLikeSetupToken(TOKEN)]).toEqual([false, true])
    expect(inOneYear(new Date(2027, 0, 5))).toBe('2028-01-05')
  })
})

describe('the settings', () => {
  it('stores a token under a name and forgets what was typed', async () => {
    api.addSetupToken.mockResolvedValue({ account: token, restarted: 0, failed: 0 })
    const wrapper = await pane()
    await wrapper.get('[data-add-setup-token]').trigger('click')
    expect(document.activeElement).toBe(wrapper.get('[data-setup-label]').element)
    const store = wrapper.get('[data-setup-store]')
    await wrapper.get('[data-setup-label]').setValue(' Build server ')
    await wrapper.get('[data-setup-token]').setValue('sk-ant-' + 'api03-made-up')
    expect(store.element.disabled).toBe(true)
    expect(wrapper.get('[data-setup-problem]').text()).toContain('API key')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    expect(store.element.disabled).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.addSetupToken).toHaveBeenCalledExactlyOnceWith({ token: TOKEN, expiresAt: inOneYear(), label: 'Build server' })
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.get('[data-setup-note]').text()).toBe('Token stored.')
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(document.activeElement).toBe(wrapper.get('[data-add-setup-token]').element)
    wrapper.unmount()
  })
  it('keeps the form and the token when the hub refuses it', async () => {
    api.addSetupToken.mockRejectedValue(new Error('This token is stored already, as “Team”.'))
    const wrapper = await pane()
    await wrapper.get('[data-add-setup-token]').trigger('click')
    await wrapper.get('[data-setup-label]').setValue('x')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('stored already')
    expect(wrapper.get('[data-setup-token]').element.value).toBe(TOKEN)
    wrapper.unmount()
  })
  it('replaces a token and says what happens to the sessions', async () => {
    api.replaceSetupToken.mockResolvedValue({ account: token, restarted: 2, failed: 1 })
    const wrapper = await pane()
    await wrapper.get('[data-provider-account="a3"] [data-token-replace]').trigger('click')
    expect(wrapper.find('[data-setup-label]').exists()).toBe(false)
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    await wrapper.get('[data-setup-expires]').setValue('2028-01-05')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.replaceSetupToken).toHaveBeenCalledExactlyOnceWith('a3', { token: TOKEN, expiresAt: '2028-01-05' })
    expect(wrapper.get('[data-setup-note]').text()).toBe('Token replaced. 2 sessions restarted with it. One session could not be reached and will use it after the next start.')
    wrapper.unmount()
  })
  it('leaves the next form alone when the list arrives late', async () => {
    api.replaceSetupToken.mockResolvedValue({ account: token, restarted: 0, failed: 0 })
    const wrapper = await pane(), lists = []
    api.listProviderAccounts.mockImplementation(() => new Promise(done => lists.push(done)))
    const replace = async () => {
      await wrapper.get('[data-provider-account="a3"] [data-token-replace]').trigger('click')
      await wrapper.get('[data-setup-token]').setValue(TOKEN)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
    }
    await replace()
    expect(wrapper.find('form').exists()).toBe(false)
    // The same form once more: it is another one, although it belongs to the same account.
    await wrapper.get('[data-provider-account="a3"] [data-token-replace]').trigger('click')
    await wrapper.get('[data-setup-token]').setValue('next')
    lists[0]({ Claude: [signIn, token, refused] })
    await flushPromises()
    expect(wrapper.get('[data-setup-token]').element.value).toBe('next')
    await wrapper.get('[data-setup-cancel]').trigger('click')

    await replace()
    await replace()
    await wrapper.get('[data-add-setup-token]').trigger('click')
    await wrapper.get('[data-setup-label]').setValue('next')
    lists[2]({ Claude: [signIn, token] })
    await flushPromises()
    lists[1]({ Claude: [signIn, token, refused] })
    await flushPromises()
    expect(wrapper.get('[data-setup-label]').element.value).toBe('next')
    expect(wrapper.find('[data-provider-account="a3"]').exists()).toBe(false)
    wrapper.unmount()
  })
  it('keeps the list and the next form when the list cannot be loaded again', async () => {
    api.addSetupToken.mockResolvedValue({ account: token, restarted: 0, failed: 0 })
    for (const [open, field] of [['[data-add-setup-token]', '[data-setup-label]'], ['[data-provider-account="a3"] [data-token-replace]', '[data-setup-token]']]) {
      const wrapper = await pane()
      let fail
      api.listProviderAccounts.mockImplementationOnce(() => new Promise((_, no) => { fail = no }))
      await wrapper.get('[data-add-setup-token]').trigger('click')
      await wrapper.get('[data-setup-label]').setValue('Build server')
      await wrapper.get('[data-setup-token]').setValue(TOKEN)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(wrapper.get('[data-setup-note]').text()).toBe('Token stored.')
      await wrapper.get(open).trigger('click')
      await wrapper.get(field).setValue('next')
      fail(new Error('offline'))
      await flushPromises()
      expect(wrapper.get(field).element.value).toBe('next')
      expect(wrapper.findAll('[data-provider-account]')).toHaveLength(3)
      expect(wrapper.get('[data-accounts-stale]').text()).toContain('out of date')

      api.listProviderAccounts.mockRejectedValueOnce(new Error('offline'))
      await wrapper.get('[data-accounts-retry]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-accounts-stale]').exists()).toBe(true)
      api.listProviderAccounts.mockResolvedValueOnce({ Claude: [signIn, token, refused, { ...token, id: 'a4' }] })
      await wrapper.get('[data-accounts-retry]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-accounts-stale]').exists()).toBe(false)
      expect(wrapper.findAll('[data-provider-account]')).toHaveLength(4)
      expect(wrapper.get(field).element.value).toBe('next')
      wrapper.unmount()
    }
  })
  it('keeps the note when the list cannot be loaded, and says nothing of a list that never was there', async () => {
    api.addSetupToken.mockResolvedValue({ account: token, restarted: 0, failed: 0 })
    const wrapper = await pane()
    await wrapper.get('[data-add-setup-token]').trigger('click')
    await wrapper.get('[data-setup-label]').setValue('Build server')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    api.listProviderAccounts.mockRejectedValue(new Error('offline'))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-setup-note]').text()).toBe('Token stored.')
    expect(wrapper.find('[data-accounts-stale]').exists()).toBe(true)
    // A keyboard is not left on a button that is gone.
    api.listProviderAccounts.mockResolvedValue({ Claude: [signIn] })
    wrapper.get('[data-accounts-retry]').element.focus()
    await wrapper.get('[data-accounts-retry]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-add-setup-token]').element)
    wrapper.unmount()

    api.listProviderAccounts.mockRejectedValue(new Error('offline'))
    const old = mount(ProviderAccountsPane, { props: { status: { claudeSubscription: true } } })
    await flushPromises()
    expect(old.find('[data-accounts-stale]').exists()).toBe(false)
    expect(old.get('[data-credential-status="claudeSubscription"]').text()).toContain('is stored')
    old.unmount()
  })
  it('keeps what was sent, and nothing takes the form away, while the token is being stored', async () => {
    let fail
    api.replaceSetupToken.mockImplementation(() => new Promise((_, no) => { fail = no }))
    const wrapper = await pane()
    await wrapper.get('[data-provider-account="a3"] [data-token-replace]').trigger('click')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    await wrapper.get('form').trigger('submit')
    const others = ['[data-add-setup-token]', '[data-provider-account="a2"] [data-token-replace]', '[data-provider-account="a3"] [data-account-remove]']
    const state = () => [...wrapper.findAll('form input').map(i => i.element.readOnly), ...others.map(s => wrapper.get(s).element.disabled)]
    expect(new Set(state())).toEqual(new Set([true]))
    for (const s of others) await wrapper.get(s).trigger('click')
    fail(new Error('Try again.'))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Try again.')
    expect(wrapper.get('[data-setup-token]').element.value).toBe(TOKEN)
    expect(new Set(state())).toEqual(new Set([false]))
    wrapper.unmount()
  })
  it('says that a token was stored also when its form is gone by then', async () => {
    let done
    api.replaceSetupToken.mockImplementation(() => new Promise(ok => { done = ok }))
    const wrapper = await pane()
    await wrapper.get('[data-provider-account="a3"] [data-token-replace]').trigger('click')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    await wrapper.get('form').trigger('submit')
    // Another row's change loads a list in which the account is missing.
    api.updateProviderAccount.mockResolvedValue({})
    api.listProviderAccounts.mockResolvedValue({ Claude: [signIn, token] })
    await wrapper.get('[data-provider-account="a2"] [data-account-make-default]').trigger('click')
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(false)
    done({ account: refused, restarted: 1, failed: 0 })
    await flushPromises()
    expect(wrapper.get('[data-setup-note]').text()).toBe('Token replaced. One session restarted with it.')
    expect(wrapper.get('[data-add-setup-token]').element.disabled).toBe(false)
    wrapper.unmount()
  })
  it('asks before it removes a token, and removes a sign-in at once as before', async () => {
    const wrapper = await pane()
    await wrapper.get('[data-provider-account="a2"] [data-account-remove]').trigger('click')
    expect(api.deleteProviderAccount).not.toHaveBeenCalled()
    expect(wrapper.get('[data-remove-ask]').text()).toContain('its plan pays')
    await wrapper.get('[data-remove-keep]').trigger('click')
    expect(wrapper.find('[data-remove-ask]').exists()).toBe(false)
    await wrapper.get('[data-provider-account="a2"] [data-account-remove]').trigger('click')
    await wrapper.get('[data-remove-confirm]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-provider-account="a1"] [data-account-remove]').trigger('click')
    await flushPromises()
    expect(api.deleteProviderAccount.mock.calls).toEqual([['Claude', 'a2'], ['Claude', 'a1']])
    wrapper.unmount()
  })
  it('does not offer a refused token as the default', async () => {
    const wrapper = await pane()
    expect(wrapper.find('[data-provider-account="a2"] [data-account-make-default]').exists()).toBe(true)
    expect(wrapper.find('[data-provider-account="a3"] [data-account-make-default]').exists()).toBe(false)
    wrapper.unmount()
  })
  it('sends no date when it was cleared', async () => {
    api.replaceSetupToken.mockResolvedValue({ account: token })
    const wrapper = await pane()
    await wrapper.get('[data-provider-account="a2"] [data-token-replace]').trigger('click')
    await wrapper.get('[data-setup-token]').setValue(TOKEN)
    await wrapper.get('[data-setup-expires]').setValue('')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.replaceSetupToken).toHaveBeenCalledExactlyOnceWith('a2', { token: TOKEN, expiresAt: null })
    wrapper.unmount()
  })
  it('offers no token on a hub that lists no accounts', async () => {
    api.listProviderAccounts.mockRejectedValue(new Error('404'))
    const wrapper = await pane()
    expect(wrapper.find('[data-add-setup-token]').exists()).toBe(false)
    wrapper.unmount()
  })
})

it('a refused token is shown for a new task but cannot be picked, unless the task is on it', () => {
  const card = credentialId => mount(AgentDecisionCard, { props: { agent: 'Claude', authMode: 'Subscription', mode: 'Interactive', credentialStatus: {}, accounts: { Claude: [signIn, token, refused] }, credentialId }, global: { stubs: { ModelPicker: true } } })
  const disabled = wrapper => wrapper.findAll('[data-account-option]').filter(o => o.element.disabled).map(o => o.attributes('data-account-option'))
  expect(disabled(card('a1'))).toEqual(['a3'])
  expect(disabled(card('a3'))).toEqual([])
})
