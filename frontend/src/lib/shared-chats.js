// What "Shared with you" says about messages from shared sessions (docs/session-sharing.md): where they arrive, and
// for which reason not. `chats` is the answer of /sessions/shared/chats.
const NAMES = { telegram: 'Telegram', slack: 'Slack', signal: 'Signal' }
const CHOICES = {
  unlinked: 'no private chat is linked. Link one in Settings → Notifications.',
  unverified: 'no number is confirmed. Add one in Settings → Notifications.',
  off: 'it is off in Settings → Notifications.'
}
const REASONS = {
  'no-address': 'your account has no email address.',
  unconfirmed: 'your email address is not confirmed by your sign-in provider.',
  shared: 'another account has the same email address.',
  unknown: 'Slack does not know your email address.',
  outside: 'Slack does not confirm that you belong to this workspace.',
  unavailable: 'Slack did not answer. Reload the page to check again.'
}

export function sharedChatLines(chats) {
  if (!chats.length) return ['No chat app is set up on this hub, so there are no messages.']
  const name = chat => NAMES[chat] || chat
  const ready = chats.filter(c => !c.problem).map(c => name(c.chat))
  // A chat somebody does not use is no news while another one works.
  const told = chats.filter(c => c.problem && (REASONS[c.problem] || !ready.length))
  return [
    ...(ready.length ? [`Messages arrive in ${new Intl.ListFormat('en').format(ready)}.`] : []),
    ...told.map(c => `${name(c.chat)}: no messages, because ${REASONS[c.problem] || CHOICES[c.problem] || 'it is not ready.'}`)
  ]
}
