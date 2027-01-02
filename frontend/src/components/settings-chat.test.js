// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SettingsDialog from './SettingsDialog.vue'

const mocks = vi.hoisted(() => ({
  config: { gitEnabled: false, slackEnabled: false, telegramEnabled: false, signalEnabled: false },
  api: {
    listApiTokens: vi.fn(),
    slackMe: vi.fn(), setSlackPrefs: vi.fn(),
    chatMe: vi.fn(), telegramLinkCode: vi.fn(), setTelegramPrefs: vi.fn(),
    unlinkTelegram: vi.fn(), setSignalPrefs: vi.fn(), verifySignal: vi.fn()
  }
}))

vi.mock('../api.js', () => ({ api: mocks.api, config: mocks.config }))

const chatMeDefault = () => ({
  telegram: { configured: true, linked: false, forum: false, enabled: true },
  signal: { configured: true, number: null, verified: false, enabled: true }
})

function mountDialog() {
  return mount(SettingsDialog, { props: { embedded: true, section: 'notifications' } })
}

describe('chat settings sections', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(mocks.config, { gitEnabled: false, slackEnabled: false, telegramEnabled: false, signalEnabled: false })
    mocks.api.listApiTokens.mockResolvedValue([])
    mocks.api.chatMe.mockResolvedValue(chatMeDefault())
  })

  it('renders the telegram section and generates a link code', async () => {
    mocks.config.telegramEnabled = true
    mocks.api.telegramLinkCode.mockResolvedValue({
      code: 'ABC123', botUsername: 'examplebot', deepLink: 'https://t.me/examplebot?start=ABC123'
    })
    const wrapper = mountDialog()
    await flushPromises()

    expect(mocks.api.chatMe).toHaveBeenCalled()
    expect(wrapper.find('[data-section="telegram"]').exists()).toBe(true)
    expect(wrapper.get('[data-telegram-status]').text()).toContain('not linked')

    await wrapper.get('[data-telegram-generate]').trigger('click')
    await flushPromises()

    expect(mocks.api.telegramLinkCode).toHaveBeenCalled()
    expect(wrapper.get('[data-telegram-code]').text()).toBe('ABC123')
    expect(wrapper.get('[data-telegram-link] a').attributes('href')).toBe('https://t.me/examplebot?start=ABC123')
  })

  it('shows linked status with forum hint and unlinks', async () => {
    mocks.config.telegramEnabled = true
    mocks.api.chatMe.mockResolvedValue({
      ...chatMeDefault(),
      telegram: { configured: true, linked: true, forum: true, enabled: true }
    })
    mocks.api.unlinkTelegram.mockResolvedValue(null)
    const wrapper = mountDialog()
    await flushPromises()

    expect(wrapper.get('[data-telegram-status]').text()).toContain('linked ✓ (forum group)')

    await wrapper.get('[data-telegram-unlink]').trigger('click')
    await flushPromises()
    expect(mocks.api.unlinkTelegram).toHaveBeenCalled()
  })

  it('warns that a Slack channel is read by others but only the owner can answer', async () => {
    mocks.config.slackEnabled = true
    mocks.api.slackMe.mockResolvedValue({ configured: true, enabled: true, channelOverride: '', email: 'a@example.com', connected: true })
    const wrapper = mountDialog()
    await flushPromises()
    const input = wrapper.get('input[placeholder="auto (your Slack DM)"]')

    expect(wrapper.find('[data-slack-channel-hint]').exists()).toBe(false)
    await input.setValue('D0123ABCD')
    expect(wrapper.find('[data-slack-channel-hint]').exists()).toBe(false)
    await input.setValue('C0123ABCD')
    expect(wrapper.get('[data-slack-channel-hint]').text()).toContain('Only you (and Collaborators')
  })

  it.each([['unconfirmed', 'as not confirmed'], ['shared', 'Another AgentHub account']])(
    'says why Slack cannot use the address: %s', async (emailProblem, text) => {
      mocks.config.slackEnabled = true
      mocks.api.slackMe.mockResolvedValue({ configured: true, enabled: true, channelOverride: '', email: 'a@example.com', connected: false, emailProblem })
      const wrapper = mountDialog()
      await flushPromises()
      expect(wrapper.get('[data-slack-email-problem]').text()).toContain(text)
      expect(wrapper.get('[data-slack-email-problem]').text().includes('no direct messages')).toBe(emailProblem === 'unconfirmed')
    })

  it('hides the telegram section when not configured', async () => {
    mocks.config.signalEnabled = true
    const wrapper = mountDialog()
    await flushPromises()

    expect(wrapper.find('[data-section="telegram"]').exists()).toBe(false)
    expect(wrapper.find('[data-section="signal"]').exists()).toBe(true)
  })

  it('saves a signal number, shows the verification hint on 202, then verifies', async () => {
    mocks.config.signalEnabled = true
    mocks.api.setSignalPrefs.mockResolvedValue(202)
    mocks.api.verifySignal.mockResolvedValue(204)
    const wrapper = mountDialog()
    await flushPromises()

    await wrapper.get('[data-signal-number]').setValue(' +1 555 123-4567 ')
    await wrapper.get('[data-signal-save]').trigger('click')
    await flushPromises()

    expect(mocks.api.setSignalPrefs).toHaveBeenCalledWith({ enabled: true, number: '+1 555 123-4567' })
    expect(wrapper.get('[data-signal-msg]').text()).toContain('Verification code sent via Signal')

    await wrapper.get('[data-signal-code]').setValue('654321')
    await wrapper.get('[data-signal-verify]').trigger('click')
    await flushPromises()

    expect(mocks.api.verifySignal).toHaveBeenCalledWith('654321')
    expect(wrapper.get('[data-signal-verify-msg]').text()).toContain('verified ✓')
  })

  it('shows "Invalid or expired code." when verification fails with 400', async () => {
    mocks.config.signalEnabled = true
    // A saved-but-unverified number makes the verify field visible on load.
    mocks.api.chatMe.mockResolvedValue({
      ...chatMeDefault(),
      signal: { configured: true, number: '+15551234567', verified: false, enabled: true }
    })
    const err = new Error('400 bad code'); err.status = 400
    mocks.api.verifySignal.mockRejectedValue(err)
    const wrapper = mountDialog()
    await flushPromises()

    await wrapper.get('[data-signal-code]').setValue('000000')
    await wrapper.get('[data-signal-verify]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-signal-verify-msg]').text()).toBe('Invalid or expired code.')
  })

  it('maps a 503 on save to the not-configured sentence', async () => {
    mocks.config.signalEnabled = true
    const err = new Error('503 {"error":"Signal is not configured on this instance."}'); err.status = 503
    mocks.api.setSignalPrefs.mockRejectedValue(err)
    const wrapper = mountDialog()
    await flushPromises()

    await wrapper.get('[data-signal-number]').setValue('+15551234567')
    await wrapper.get('[data-signal-save]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-signal-msg]').text()).toBe('Signal is not configured on this instance.')
  })

  it('maps signal error statuses to inline messages', async () => {
    mocks.config.signalEnabled = true
    const err = new Error('409 taken'); err.status = 409
    mocks.api.setSignalPrefs.mockRejectedValue(err)
    const wrapper = mountDialog()
    await flushPromises()

    await wrapper.get('[data-signal-number]').setValue('+15551234567')
    await wrapper.get('[data-signal-save]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-signal-msg]').text()).toContain('already linked to another account')
  })

  it('hides the signal section when not configured', async () => {
    mocks.config.telegramEnabled = true
    const wrapper = mountDialog()
    await flushPromises()

    expect(wrapper.find('[data-section="signal"]').exists()).toBe(false)
  })

  it('skips loading chat settings when neither platform is configured', async () => {
    const wrapper = mountDialog()
    await flushPromises()

    expect(mocks.api.chatMe).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('No chat integration')
  })
})
