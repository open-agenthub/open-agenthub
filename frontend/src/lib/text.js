import { modeLabel } from './status.js'
// Small pure helpers (unit-tested) shared across components.

/** Short display name for a repo clone URL: strips scheme/host and a trailing .git. */
export function repoShortName(url) {
  if (!url) return ''
  return String(url).replace(/^[a-z]+:\/\/[^/]+\//i, '').replace(/^git@[^:]+:/i, '').replace(/\.git$/i, '')
}

/**
 * Every repository url of a session, own or shared. A session shared with the caller arrives in
 * the sanitised shape (#601), which names its repositories `repositoryUrls` and has neither
 * `repoUrl` nor `repos`; reading only those showed shared rows without a repository, filed them
 * under "No repository" and kept repository searches from finding them.
 */
export function sessionRepoUrls(session) {
  const urls = [session?.repoUrl, ...(session?.repos || []).map(r => r.url), ...(session?.repositoryUrls || [])]
  return [...new Set(urls.filter(Boolean))]
}

/** The first repository url of a session, or ''. */
export function sessionRepoUrl(session) { return sessionRepoUrls(session)[0] || '' }

/** Whether a session matches a free-text search query (title / repo / mode / who shared it). */
export function sessionMatches(session, query) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return true
  const authLabel = session.authMode === 'ApiKey' ? 'API key' : session.authMode === 'Auto' ? 'Auto legacy' : session.authMode
  const fields = [session.title, session.description, session.mode, modeLabel(session.mode), session.agent, session.authMode, authLabel,
    session.sharedBy, session.projectName, session.sharedViaProject, ...sessionRepoUrls(session)]
  return fields.filter(Boolean).some(v => String(v).toLowerCase().includes(q))
}

/** Uppercase initials (max 2) for an avatar, e.g. "mira.berger" / "Mira Berger" -> "MB". */
export function initials(name) {
  const parts = String(name || '').split(/[\s._@-]+/).filter(Boolean)
  if (!parts.length) return '?'
  return parts.slice(0, 2).map(p => p[0].toUpperCase()).join('')
}
