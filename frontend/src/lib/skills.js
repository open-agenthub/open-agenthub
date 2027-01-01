import { compareTexts } from './text-diff.js'
import { diffCount } from './diff-lines.js'

// A skill's name is a folder name for the agent. A person reads words; the name itself is shown beside them.
export function skillTitle(name) {
  const words = String(name || '').replaceAll('-', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export const counted = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

export function ago(iso, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 6e4))
  if (minutes < 60) return minutes < 2 ? 'just now' : `${minutes} minutes ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${counted(hours, 'hour')} ago`
  const days = Math.round(hours / 24)
  return days < 31 ? days === 1 ? 'yesterday' : `${days} days ago`
    : new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

// The hub names a session or a person only to those who may know them, so the words must do without.
export function savedByWords(savedBy) {
  if (savedBy?.kind === 'you') return 'you'
  if (savedBy?.kind === 'session') return savedBy.name ? `the session “${savedBy.name}”` : 'a session'
  return savedBy?.name || 'somebody else'
}

const FIXED = {
  personal: { name: 'Personal', group: 'Only you', who: 'Used by all your sessions. Only you see them.' },
  everyone: { name: 'Organisation', group: 'From others', who: 'Shared with everyone here. Used by all your sessions.' },
  shared: { name: 'Shared with you', group: 'From others', who: 'Shared with you or one of your groups. Used by all your sessions.' }
}
export function libraryWords(library) {
  if (!library) return { name: 'All', group: '', who: 'Everything you can read, from every project.' }
  return FIXED[library.key] || (library.name
    ? { name: library.name, group: 'Projects', who: 'Used by every session in this project.' }
    : { name: 'From a deleted project', group: 'Projects', who: 'The project is gone. No session uses these skills any more.' })
}

// Path and text of everything a version holds, the guide first.
const contents = version => new Map(version ? [['SKILL.md', version.content || ''], ...(version.files || []).map(f => [f.path, f.content || ''])] : [])
export function versionChanges(before, after) {
  const a = contents(before), b = contents(after)
  return [...new Set([...b.keys(), ...a.keys()])].filter(path => a.get(path) !== b.get(path)).map(path => {
    const rows = compareTexts(a.get(path), b.get(path))
    return { path, rows, count: diffCount(rows), state: !a.has(path) ? 'new file' : !b.has(path) ? 'removed' : '' }
  })
}

// The block between the dashes is for the agent; its description stands above the text already.
export function guideText(content) {
  return String(content || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '')
}

// /skills, /skills/<id> and /skills?session=<id>.
export function skillsPath({ id = null, session = null } = {}) {
  return (id ? `/skills/${encodeURIComponent(id)}` : '/skills') + (session ? `?session=${encodeURIComponent(session)}` : '')
}
export function skillsFromLocation({ pathname, search }) {
  const match = String(pathname || '').match(/^\/skills\/([^/]+)\/?$/)
  let id = null
  if (match) { try { id = decodeURIComponent(match[1]) } catch { id = match[1] } }
  return { id, session: new URLSearchParams(search).get('session') || null }
}
