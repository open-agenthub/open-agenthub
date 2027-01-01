// The secret selection of a session as the dialogs edit it (docs/session-secrets.md).
//
// On the wire a session's `secretIds` is null ("follow the project", which is nothing outside a
// project), an explicit list (narrowed), or ['*'] in an edit to go back to null — the same
// conventions as the git token selection, with the opposite default: outside a project nothing
// is ticked until the owner ticks it.

export const DELIVERIES = [
  { value: 'env', label: 'Environment variable' },
  { value: 'file', label: 'File in ~/.secrets' },
  { value: 'browser', label: 'Typed into the browser' }
]
export const deliveryOf = value => DELIVERIES.some(d => d.value === value) ? value : 'env'

// What the person is told wherever they allow a website (docs/design/browser-secrets.md).
export const BROWSER_PROMISE = 'AgentHub types it only on websites you allow.'
export const BROWSER_RESET = 'First use can close tabs, discard unsaved input and sign out sites without cookies. Direct access (9222) turns off.'
export const BROWSER_LIMIT = 'Use a strong password. A screenshot can show text displayed by the site. The site can also put the value in a downloaded file the agent can read. ' + BROWSER_RESET
// SecretMask.MinLength.
export const SHORT_SECRET_NOTE = 'Typing a browser secret by name requires at least 8 characters.'
export const isShortSecret = value => Boolean(value) && [...value].length < 8

/** The websites as typed, one per line. The hub checks them and reduces each to its origin. */
export const parseSites = text => String(text || '').split(/[\s,]+/).filter(Boolean)

const hostOf = site => { try { return new URL(site).host } catch { return '' } }
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/**
 * Why a person should look twice at the website an agent asks for, or ''. The hub has already turned
 * other alphabets into punycode; that is shown as it is and explained here. `allowed`: the websites the
 * secret has so far.
 */
export function siteWarning(site, allowed = []) {
  const host = hostOf(site)
  if (host.split('.').some(label => label.startsWith('xn--'))) return 'This address uses letters of another alphabet and can look like a different website.'
  const like = allowed.find(other => {
    const known = hostOf(other)
    if (!known || !host || known === host) return false
    // "bank.example.other.example" belongs to other.example; "signin.bank.example" to bank.example.
    return host.includes(known) && !host.endsWith(`.${known}`) || distance(host, known) <= 2
  })
  return like ? `This looks like ${like}, but it is a different website.` : ''
}

// SessionSecretStore.MaxValueBytes: the store counts UTF-8 bytes, not characters, so a key
// with non-ASCII comments is refused by the server well before its character count says so.
export const MAX_SECRET_BYTES = 16 * 1024

export function secretValueBytes(value) {
  return new TextEncoder().encode(value || '').length
}

export function formatSecretSize(bytes) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`
}

/** Why the hub took no answer to a secret request: somebody else was first (docs/session-secrets.md). */
export function requestConflict(error) {
  if (error?.status !== 409) return ''
  const { error: code, answeredBy, status } = error.body || {}, who = answeredBy || 'Somebody else'
  if (code === 'request_busy') return `${who} is entering it right now.`
  if (code !== 'request_closed') return ''
  return status === 'provided' ? `${who} has already entered it.` : status === 'refused' ? `${who} has refused it.` : 'The agent is no longer waiting for it.'
}

/**
 * What became of an entry that did not count, in words that promise no more than the hub knows: it can
 * have been in the session, or be there still. `cleanup` and `replaced` are the hub's; `sent` means
 * that the connection broke and nobody here knows whether it arrived.
 */
export function entryFate({ cleanup, replaced, sent } = {}) {
  const parts = []
  if (replaced) parts.push('The stored secret may have its new value already, also in other sessions that use it.')
  if (cleanup === 'pending') parts.push('Your entry can still be in this session; it is being removed.')
  else if (cleanup === 'done') parts.push('Your entry may have been in this session for a moment; it has been removed.')
  if (parts.length) return parts.join(' ')
  return sent ? 'The connection broke while your entry was sent, so it may have arrived.' : 'What you typed was not saved.'
}

/** Why an answer failed, or '' when the message of the error itself has to do. */
export function deliveryError(error) {
  const conflict = requestConflict(error)
  if (conflict) return error.body.error === 'request_closed' ? `${conflict} ${entryFate(error.body)}` : conflict
  const { error: reason, cleanup, replaced } = error?.body || {}
  const left = replaced || cleanup === 'pending' ? ` ${entryFate({ cleanup: cleanup === 'pending' ? cleanup : '', replaced })}` : ''
  // Refused after the value was stored: the hub's own reason, and what is left.
  if (error?.status === 400 && left) return `${reason}${left}`
  if (reason !== 'secret_not_delivered') return ''
  return `The hub could not deliver it.${left} Try again${cleanup === 'pending' ? ' in a few minutes' : ''}.`
}

export function deliveryLabel(delivery) {
  return deliveryOf(delivery)
}

/** The secrets a session in `project` can be given: the project's selection, or every stored one outside a project. */
export function secretOptions(secrets, project) {
  const list = Array.isArray(secrets) ? secrets : []
  if (!project) return list
  const ids = Array.isArray(project.secretIds) ? project.secretIds : []
  return list.filter(secret => ids.includes(secret.id))
}

/** The ids a stored selection ticks: null ticks the whole project, or nothing outside one. */
export function secretSelectionFor(current, options, inProject) {
  const ids = options.map(secret => secret.id)
  if (Array.isArray(current)) return ids.filter(id => current.includes(id))
  return inProject ? ids : []
}

function ticked(selected, options) {
  return options.map(secret => secret.id).filter(id => selected.includes(id))
}

function followsProject(selected, options, inProject) {
  return inProject ? options.length === 0 || ticked(selected, options).length === options.length
    : ticked(selected, options).length === 0
}

/** What a create sends: null to follow the project (or for nothing outside one), else the ticked ids. */
export function secretIdsPayload(selected, options, inProject) {
  return followsProject(selected, options, inProject) ? null : ticked(selected, options)
}

/**
 * What an edit or duplicate sends: nothing when the selection is what the session already has,
 * ['*'] to go back to following the project (null means "unchanged" in an edit), else the ids.
 */
export function secretIdsChange(selected, options, inProject, current) {
  // A project that selects nothing offers no choice, so there is nothing to change either.
  if (inProject && options.length === 0) return {}
  const follow = followsProject(selected, options, inProject)
  if (!Array.isArray(current)) return follow ? {} : { secretIds: ticked(selected, options) }
  if (follow) return inProject ? { secretIds: ['*'] } : (current.length ? { secretIds: [] } : {})
  const chosen = ticked(selected, options)
  const kept = secretSelectionFor(current, options, inProject)
  const same = chosen.length === kept.length && chosen.every(id => kept.includes(id))
  return same ? {} : { secretIds: chosen }
}

/**
 * Pairs of secrets that would land in the same place in one session (#253): the same delivery and
 * the same name, compared exactly as the pod sees it (API_KEY and api_key are two variables).
 * Returns [{ delivery, name, secrets: [...] }], empty when nothing collides. Stored names are not
 * unique, so this is where a duplicate becomes a problem — only once one session would get both.
 */
export function secretConflicts(secrets) {
  const groups = new Map()
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    if (!secret) continue
    const key = `${secret.delivery}\u0000${secret.name}`
    const group = groups.get(key) || { delivery: secret.delivery, name: secret.name, secrets: [] }
    if (!group.secrets.some(s => s.id === secret.id)) group.secrets.push(secret)
    groups.set(key, group)
  }
  return [...groups.values()].filter(group => group.secrets.length > 1)
}

/** Where a secret lands, as the agent would look for it. */
export function secretPlace(secret) {
  // Nowhere in the session: the agent has the name only.
  if (secret.delivery === 'browser') return secret.name
  return secret.delivery === 'file' ? `~/.secrets/${secret.name}` : `$${secret.name}`
}

/** The stored secrets a dialog's choices would give a session: its ticked selection and its grants. */
export function chosenSecrets(stored, selectedIds, grants) {
  const ids = new Set([...(selectedIds || []), ...(grants || []).map(g => g.secretId)])
  return (Array.isArray(stored) ? stored : []).filter(secret => ids.has(secret.id))
}

/** Whether another secret in `list` lands in the same place; the pickers then show the id, the one thing telling the two rows apart. */
export function hasNamesake(list, secret) {
  return (Array.isArray(list) ? list : []).some(other => other.id !== secret.id && other.name === secret.name && other.delivery === secret.delivery)
}

/**
 * Where a stored secret is used (#254): the projects whose selection holds it, and the owner's
 * sessions that receive it, each with how — from the hub's own `effectiveSecrets`, so this shows
 * what the sessions actually get rather than a second reading of the selection rules.
 */
export function secretUsage(secretId, sessions, projects) {
  return {
    projects: (Array.isArray(projects) ? projects : []).filter(p => (p.secretIds || []).includes(secretId)),
    sessions: (Array.isArray(sessions) ? sessions : []).flatMap(session => {
      const held = (session.effectiveSecrets || []).find(s => s.id === secretId)
      return held ? [{ session, provenance: held.provenance, inheritToChildren: !!held.inheritToChildren }] : []
    })
  }
}

/** How a session got a secret, in the words the session view uses. `project` covers an explicit
 * selection too; with a project it is that project's selection. */
export function provenanceLabel(use, projects) {
  if (use.provenance === 'granted') return 'granted directly'
  if (use.provenance === 'inherited') return 'inherited from its parent'
  if (use.provenance === 'requested') return 'requested by the agent'
  const project = (projects || []).find(p => p.id === use.session.projectId)
  return project ? `via project ${project.name}` : 'selected for it'
}

export function sessionHref(id) {
  return `/s/${encodeURIComponent(id)}`
}

/**
 * The one control for what a session gets of a secret (#329). A session stores two things: the
 * selection (`secretIds`, the project's or its own) and grants (`secretGrants`). They used to have
 * a control each, ticks for the selection and three buttons for the grants, side by side in every
 * session dialog. The three levels below cover both, because the hub already treats a selected
 * secret as one that passes to child sessions: a spawn gets the parent's selection, and
 * `secrets_list` reports `inheritToChildren` for it.
 */
export const GRANT_LEVELS = [
  { value: 'none', label: 'Not allowed' },
  { value: 'session', label: 'This session' },
  { value: 'children', label: 'Also child sessions' }
]

/**
 * The level a stored state shows. `selected` is the dialogs' list of ticked ids
 * (secretSelectionFor), `grants` the session's grants.
 */
export function secretLevel(id, selected, grants) {
  const grant = (grants || []).find(g => g.secretId === id)
  if (grant?.inheritToChildren || (selected || []).includes(id)) return 'children'
  return grant ? 'session' : 'none'
}

/**
 * The selection and grants after the owner picks `level` for one secret; everything else is left
 * as it was, so a dialog nobody touched still sends nothing. `selectable` is what the selection can
 * hold here: the project's selection inside a project, every stored secret outside one.
 * - none: neither selected nor granted.
 * - session: a grant without inheritance, and out of the selection, which would pass it on.
 * - children: an existing grant inherits; otherwise the secret goes back into the selection where
 *   it can (with all of a project's secrets back in, the session follows the project again), and
 *   only a secret the selection cannot hold becomes an inheriting grant.
 */
export function withSecretLevel(id, level, { selected = [], grants = [], selectable = [] }) {
  if (secretLevel(id, selected, grants) === level) return { selected, grants }
  const grant = grants.find(g => g.secretId === id)
  const without = selected.filter(s => s !== id)
  if (level === 'none') return { selected: without, grants: grants.filter(g => g.secretId !== id) }
  if (level === 'session') {
    return {
      selected: without,
      grants: grant ? grants.map(g => g.secretId === id ? { ...g, inheritToChildren: false } : g)
        : [...grants, { secretId: id, inheritToChildren: false }]
    }
  }
  if (grant) return { selected, grants: grants.map(g => g.secretId === id ? { ...g, inheritToChildren: true } : g) }
  if (selectable.includes(id)) return { selected: selected.includes(id) ? selected : [...selected, id], grants }
  return { selected, grants: [...grants, { secretId: id, inheritToChildren: true }] }
}
