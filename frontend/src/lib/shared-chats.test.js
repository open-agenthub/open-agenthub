import { expect, it } from 'vitest'
import { sharedChatLines } from './shared-chats.js'

it('names where messages arrive and every reason a person cannot see otherwise', () => {
  expect(sharedChatLines([])[0]).toContain('No chat app')
  expect(sharedChatLines([{ chat: 'telegram', problem: null }, { chat: 'slack' }])).toEqual(['Messages arrive in Telegram and Slack.'])
  expect(sharedChatLines(['telegram', 'slack', 'signal'].map(chat => ({ chat })))).toEqual(['Messages arrive in Telegram, Slack, and Signal.'])
  expect(sharedChatLines([{ chat: 'signal', problem: 'unverified' }])).toEqual(['Signal: no messages, because no number is confirmed. Add one in Settings → Notifications.'])
  // Not using Telegram is a choice; an address that is not confirmed is not.
  expect(sharedChatLines([{ chat: 'telegram', problem: 'unlinked' }, { chat: 'slack', problem: null }])).toEqual(['Messages arrive in Slack.'])
  expect(sharedChatLines([{ chat: 'telegram', problem: null }, { chat: 'slack', problem: 'unconfirmed' }])).toEqual([
    'Messages arrive in Telegram.', 'Slack: no messages, because your email address is not confirmed by your sign-in provider.'])
  expect(sharedChatLines([{ chat: 'slack', problem: 'outside' }])).toEqual(['Slack: no messages, because Slack does not confirm that you belong to this workspace.'])
  expect(sharedChatLines([{ chat: 'telegram', problem: 'off' }, { chat: 'slack', problem: 'shared' }])).toEqual([
    'Telegram: no messages, because it is off in Settings → Notifications.', 'Slack: no messages, because another account has the same email address.'])
})
