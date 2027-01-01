import { NOW } from './fixtures.js'
// A name is a folder name for the agent; a person reads words.
export const title = name => { const text = name.replaceAll('-', ' '); return text[0].toUpperCase() + text.slice(1) }
export function ago(iso) {
  const hours = Math.round((NOW - Date.parse(iso)) / 3600e3)
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  const days = Math.round(hours / 24)
  return days === 1 ? 'yesterday' : days < 31 ? `${days} days ago` : new Date(iso).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })
}
export const who = by => by.kind === 'person' ? (by.name === 'You' ? 'you' : by.name) : by.title ? `the session “${by.title}”` : 'a session that was deleted'
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
