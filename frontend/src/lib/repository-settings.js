// Whether a repository's own agent settings start with a session (docs/project-agent-settings.md).
import { ref } from 'vue'

const PORTS = { http: 80, https: 443, ssh: 22, git: 9418 }

/**
 * One name for the addresses of a repository: "host/path" in one spelling. RepositorySettingsChoices.Key in the hub does
 * the same step by step, and the tests of both read lib/fixtures/repository-keys.json.
 */
export function repositoryKey(address) {
  const text = String(address || '').trim(), full = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(text), colon = text.indexOf(':')
  if (!full && colon < 1) return ''
  const scheme = full ? full[1].toLowerCase() : 'ssh'
  // Read as https in any case: for other schemes the two sides treat the host differently.
  const rest = full ? full[2] : text.slice(0, colon) + '/' + text.slice(colon + 1)
  const authority = rest.split(/[/\\?#]/, 1)[0]
  // The hub does not read a host with an escape in it either.
  if (authority.slice(authority.lastIndexOf('@') + 1).includes('%')) return ''
  let url
  try { url = new URL('https://' + rest) } catch { return '' }
  // From the text: the parser drops 443, which is a port of its own for any other scheme.
  const port = Number(/:(\d+)$/.exec(authority)?.[1] || PORTS[scheme])
  const host = url.hostname + (port === PORTS[scheme] || !port ? '' : ':' + port)
  let path = url.pathname.replace(/^\/+|\/+$/g, '')
  try { path = path.split('/').map(part => encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/') } catch { return '' }
  // Last, when an escaped dot has become one.
  path = path.replace(/\.git$/i, '')
  return path ? `${host}/${path}` : ''
}

/**
 * The value of the box before the person touches it. Used for a repository of their connected Git account and
 * left out for any other address, unless they chose otherwise last time. One session has one value, so a single
 * repository that is left out decides for all.
 */
export function usedByDefault(repos, choices = {}, listed = [], offUnlessChosen = false) {
  return repos.every(repo => choices[repositoryKey(repo.url)] ?? (!offUnlessChosen && (!!repo.providerId || listed.includes(repositoryKey(repo.url)))))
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

/** What the repository allows for Cursor and this session does not (docs/cursor-permissions.md). */
export const notAllowedByRepository = session => session.repositorySettingsReport?.notAllowed || []
export const setAsideFiles = session => session.repositorySettingsReport?.setAside || []

/** The start that could not leave them out names this way on (agent-runtime/common/project-settings.js). */
export function couldNotLeaveOut(session) {
  return session.repositorySettings === false && /agent settings of the repository could not be left out/.test(session.failureReason || '')
}

/**
 * The person's last choices, and whether the administrator leaves the settings out unless somebody chooses them. Read for
 * every repository that is picked and once more by whoever is about to send: a page can stay open for days, and the
 * administrator may have changed the default since. A read that fails or takes too long also ends what an earlier one
 * said. Everything nobody chose in the dialog is then left out, and the box shows that.
 */
export function useRepositoryChoices(loadChoices, loadDefaults, limit = 3000) {
  const choices = ref({}), offUnlessChosen = ref(false)
  let pending = null
  function read() {
    let timer
    return pending ??= Promise.race([
      Promise.all([Promise.resolve().then(loadChoices), Promise.resolve().then(loadDefaults)]),
      new Promise((_, reject) => { timer = setTimeout(reject, limit) })
    ]).then(([found, defaults]) => {
      choices.value = found || {}
      // Any value this page does not know leaves more out than "as today". An older hub has none.
      offUnlessChosen.value = (defaults?.repositorySettings ?? 'AsToday') !== 'AsToday'
    }, () => { choices.value = {}; offUnlessChosen.value = true }).finally(() => { clearTimeout(timer); pending = null })
  }
  return { choices, offUnlessChosen, read }
}

export function fileList(files, limit = 5) {
  return files.slice(0, limit).join(', ') + (files.length > limit ? ` and ${files.length - limit} more` : '')
}
