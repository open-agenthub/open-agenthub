// Whether a repository's own agent settings start with a session (docs/project-agent-settings.md).
import { ref } from 'vue'

/** One name for the addresses of a repository: "host/path". Kept in step with RepositorySettingsChoices.Key. */
export function repositoryKey(url) {
  const text = String(url || '').trim()
  let host = '', path = ''
  if (text.includes('://')) {
    try { const parsed = new URL(text); host = parsed.host; path = parsed.pathname } catch { return '' }
  } else {
    const colon = text.indexOf(':')
    if (colon < 1) return ''
    host = text.slice(text.lastIndexOf('@', colon) + 1, colon)
    path = text.slice(colon + 1)
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return path ? `${host.toLowerCase()}/${path}` : ''
}

/**
 * The value of the box before the person touches it. Used for a repository of their connected Git account and
 * left out for any other address, unless they chose otherwise last time. One session has one value, so a single
 * repository that is left out decides for all.
 */
export function usedByDefault(repos, choices = {}, listed = []) {
  return repos.every(repo => choices[repositoryKey(repo.url)] ?? (!!repo.providerId || listed.includes(repositoryKey(repo.url))))
}

/** What the session page says, or null. Only for a session that is to run without the settings. */
export function repositorySettingsState(session) {
  if (session.repositorySettings !== false) return null
  const report = session.repositorySettingsReport
  if (report) {
    const leftOut = report.leftOut || [], present = report.present || []
    return leftOut.length || present.length ? { kind: present.length ? 'kept' : 'leftOut', leftOut, present } : null
  }
  return session.repositorySettingsUnanswered ? { kind: 'noAnswer', leftOut: [], present: [] } : null
}

/** The start that could not leave them out names this way on (agent-runtime/common/project-settings.js). */
export function couldNotLeaveOut(session) {
  return session.repositorySettings === false && /agent settings of the repository could not be left out/.test(session.failureReason || '')
}

/** The person's last choices. A late or failed answer must not turn an "off" into the plain default, so whoever is about
 * to send waits for it, and asks again after a failure, but not for long: the page also works without them. */
export function useRepositoryChoices(load) {
  const choices = ref({})
  let loaded = false, pending = null
  function read() {
    pending ??= Promise.resolve().then(load).then(found => { choices.value = found || {}; loaded = true }, () => {}).finally(() => { pending = null })
    return pending
  }
  async function ready(limit = 3000) {
    if (loaded) return
    let timer
    await Promise.race([read(), new Promise(resolve => { timer = setTimeout(resolve, limit) })])
    clearTimeout(timer)
  }
  return { choices, read: () => loaded ? undefined : read(), ready }
}

export function fileList(files, limit = 5) {
  return files.slice(0, limit).join(', ') + (files.length > limit ? ` and ${files.length - limit} more` : '')
}
