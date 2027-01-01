// A Claude setup token as an account (docs/claude-setup-token.md): what the lists and pickers say about one.

const DAY = 864e5
const WARN_DAYS = 30
const PREFIX = 'sk-ant-oat01-'

export const isSetupToken = account => account?.kind === 'setup-token'

/** Refused by Claude. Not meant for a sign-in: that is repaired by signing in within a session, so it stays selectable. */
export const isRefusedToken = account => isSetupToken(account) && !!account.needsLogin

// The stored date has no time zone. Read as UTC it would be the day before in the Americas.
const localDay = text => { const [y, m, d] = String(text).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d) }
const shown = (day, year = true) => day.toLocaleDateString([], { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) })

function daysLeft(account, now) {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  // Rounded: a change of daylight saving time makes one of the days 23 or 25 hours long.
  return Math.round((localDay(account.expiresAt) - today) / DAY)
}

/** Refused, or past the date the person entered: nothing to start new work on. */
export const isEndedToken = (account, now = Date.now()) =>
  isRefusedToken(account) || (isSetupToken(account) && !!account.expiresAt && daysLeft(account, now) < 0)

/** What an ended token that is the default means for new tasks. The hub passes over a refused one while there is
 * another account; the date is only what somebody typed, so it still uses one that should have ended. */
export function endedDefaultNote(account, accounts, now = Date.now()) {
  if (!account.isDefault || !isEndedToken(account, now)) return ''
  return isRefusedToken(account) && accounts.some(other => !isRefusedToken(other))
    ? 'It is your default; new tasks use another account until then.' : 'New tasks use this account.'
}

/** The line below an account in the settings: `{ text, warn }`, or null when there is nothing to say. */
export function accountValidity(account, now = Date.now()) {
  if (!isSetupToken(account)) return account?.needsLogin ? { warn: true, text: 'No longer accepted. Sign in again in a session.' } : null
  if (account.needsLogin) return { warn: true, text: 'Claude no longer accepts this token. Replace it with a new one.' }
  if (!account.expiresAt) return { warn: false, text: 'No expiry date given' }
  const left = daysLeft(account, now), date = shown(localDay(account.expiresAt))
  if (left < 0) return { warn: true, text: `Expired on ${date}. Replace it with a new one.` }
  if (left > WARN_DAYS) return { warn: false, text: `Expires on ${date}` }
  return { warn: true, text: left ? `Expires in ${left} ${left === 1 ? 'day' : 'days'}, on ${date}` : 'Expires today' }
}

/** What a picker adds to the name: a token has no e-mail address that would tell it from a sign-in. */
export function setupTokenNote(account, now = Date.now()) {
  if (!isSetupToken(account)) return ''
  if (account.needsLogin) return 'setup token, no longer accepted'
  if (!account.expiresAt) return 'setup token'
  const left = daysLeft(account, now)
  return 'setup token' + (left < 0 ? ', expired' : left <= WARN_DAYS ? `, expires ${shown(localDay(account.expiresAt), false)}` : '')
}

/** Whether a text can be a setup token at all; the hub checks the rest. */
export const startsLikeSetupToken = text => new RegExp(`^${PREFIX}\\S`).test(String(text || '').replace(/\s+/g, ''))

/** Why a text is no setup token, or '' also while one is being typed. A terminal breaks the long line, so spaces are left to the hub. */
export function setupTokenMistake(text) {
  const token = String(text || '').replace(/\s+/g, '')
  if (/^sk-ant-api/.test(token)) return 'This is an API key, not a setup token. Store it under “API keys”.'
  return token.startsWith(PREFIX) || PREFIX.startsWith(token) ? '' : 'This is not a setup token. It starts with sk-ant-oat01-.'
}

export function inOneYear(now = new Date()) {
  const day = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate())
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}
