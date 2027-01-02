import { auth, getIdToken, getToken, signInAgain } from './auth.js'
import { failureText, SIGN_IN_EXPIRED, UNREACHABLE } from './lib/errors.js'
import { setHubTime } from './lib/clock.js'
export { initAuth, auth, config } from './auth.js'

// Bearer header from the current access token (empty in "auth disabled" mode), plus the ID
// token when the backend reads groups from it (see getIdToken).
async function authHeaders() {
  const t = await getToken()
  if (!t) return {}
  const idToken = getIdToken()
  return idToken ? { Authorization: `Bearer ${t}`, 'X-AgentHub-Id-Token': idToken } : { Authorization: `Bearer ${t}` }
}

// On 401, sign in again: back to the provider (expired or invalid token), or back to the key
// prompt in API-key mode (the stored key was rotated). `stay` only says so: the page repeats some
// requests, and it alone knows whether a newer one was answered in the meantime (#927).
function handle401(stay = false) {
  if (auth.enabled && !stay) signInAgain()
  throw Object.assign(new Error(SIGN_IN_EXPIRED), { status: 401 })
}

// fetch() fails without an answer as "Failed to fetch". The type stays: callers tell by the missing
// `.status` that the hub never answered.
async function send(url, init) {
  try { return await fetch(url, init) }
  catch (e) { if (e?.name === 'TypeError') e.message = UNREACHABLE; throw e }
}

// Builds the Error for a failed response. The message is a sentence, because about thirty places print
// it as it is; whoever has to tell failures apart reads the fields, never the text: `.status`, `.body`
// (the parsed answer), and for the statuses below `.code` and what a refused save sends.
// A 402 additionally carries `.code`: every enterprise endpoint answers it with
// `{error: "An active enterprise license is required."}`, and the sharing service also sends
// `code: "license_required"` — the gate must not depend on which of the two a given controller
// produces, so the code is normalised here, once.
async function responseError(res) {
  const text = await res.text()
  const err = new Error(failureText(res.status, text))
  err.status = res.status
  try { const body = JSON.parse(text); if (body && typeof body === 'object') err.body = body } catch { /* not JSON */ }
  // 503 too: a secret delete whose session copies are not all cleared answers
  // `secret_copies_pending` (#303), and the settings page keys its retry on that code.
  if ((res.status === 409 || res.status === 503) && err.body) {
    const { code, version, saved, legacy, reason } = err.body
    Object.assign(err, { code, version, saved, legacy, reason })
  }
  if (res.status === 402) err.code = err.body?.code || 'license_required'
  return err
}

// `sending` is asked right before the request leaves: false drops it. The login may have to be renewed
// first, which takes as long as the identity provider does. `answered` gets a successful answer itself.
async function req(method, path, body, signal, { cache, answered, sending, extra, stay } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra, ...(await authHeaders()) }
  if (sending && !sending()) throw new DOMException('Cancelled before it was sent.', 'AbortError')
  const res = await send(`/api${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body), signal, cache })
  if (res.status === 401) handle401(stay)
  if (!res.ok) throw await responseError(res)
  answered?.(res)
  return res.status === 204 ? null : res.json()
}

// Like req(), but resolves to the HTTP status code (the caller distinguishes
// e.g. 202 "verification sent" from 204 "saved") and throws an Error carrying
// `.status` so failures (400/409/429/503) can be mapped to inline messages.
async function reqStatus(method, path, body) {
  const res = await send(`/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: body ? JSON.stringify(body) : undefined
  })
  if (res.status === 401) handle401()
  if (!res.ok) throw await responseError(res)
  return res.status
}
// A switch is refused with a code and, when the agent sent one, its own line (#478); both are
// shown in the picker, so they are kept apart instead of folded into the message.
async function switchSessionModel(id, model, effort) {
  const res = await send(`/api/sessions/${encodeURIComponent(id)}/model${effort ? '/effort' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ model, effort })
  })
  if (res.status === 401) handle401()
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(body?.error || String(res.status))
    err.status = res.status
    err.code = body?.error || null
    err.detail = body?.detail || null
    throw err
  }
  return body
}
async function uploadSessionFile(upload, body, options = {}) {
  if (!upload?.url || !['proxy', 'presigned'].includes(upload.kind))
    throw new Error('Invalid upload descriptor')
  const headers = { ...(upload.headers || {}) }
  if (upload.kind === 'proxy') Object.assign(headers, await authHeaders())
  const init = { method: 'PUT', headers, body }
  if (options.signal) init.signal = options.signal
  const res = await send(upload.url, init)
  if (res.status === 401 && upload.kind === 'proxy') handle401()
  if (!res.ok) throw await responseError(res)
  return null
}

async function fileContent(path, authenticated) {
  const res = await send(`/api${path}`, {
    method: 'GET',
    headers: authenticated ? await authHeaders() : {}
  })
  if (res.status === 401 && authenticated) handle401()
  if (!res.ok) throw await responseError(res)
  return res.blob()
}

async function sharedReq(path, method = 'GET', body) {
  const res = await send(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok) throw await responseError(res)
  return res.status === 204 ? null : res.json()
}


export const api = {
  async transcribe(audio, signal, spoken = navigator.language) {
    const language = spoken.split('-')[0].toLowerCase()
    const res = await send(`/api/dictation?language=${encodeURIComponent(language)}`, {
      method: 'POST', headers: await authHeaders(), body: audio, signal, redirect: 'error'
    })
    if (!res.ok) throw new Error('Transcription failed')
    return (await res.json()).text
  },
  // `stay`: see handle401. Only the page's own repeated requests pass it.
  listSessions: async (signal, { stay } = {}) => {
    const [owned, shared] = await Promise.all([
      // The answer with the deadlines also says what time it is there.
      req('GET', '/sessions', undefined, signal, { cache: 'no-store', stay, answered: res => setHubTime(res.headers) }),
      req('GET', '/sessions/shared', undefined, signal, { cache: 'no-store', stay }).catch(error => { if (error.status === 402) return []; throw error })
    ])
    return [...owned, ...shared.filter(session => !owned.some(item => item.id === session.id))]
  },
  findShareRecipients: (id, query) => req('GET', `/ee/sessions/${encodeURIComponent(id)}/shares/recipients?query=${encodeURIComponent(query)}`),
  controlHistory: id => req('GET', `/sessions/${encodeURIComponent(id)}/control-history`),
  getSession: (id) => req('GET', `/sessions/${id}`),
  checkRunStop: id => req('GET', `/sessions/${encodeURIComponent(id)}/stop-run`, null, null, { cache: 'no-store' }),
  stopRun: (id, target) => req('POST', `/sessions/${encodeURIComponent(id)}/stop-run`, target),
  sessionCommands: id => req('GET', `/sessions/${encodeURIComponent(id)}/commands`),
  // Account-aware model lists (#461): the caller's stored catalog for an account, a refresh through
  // one of their running sessions on it, and a session's own catalog.
  modelCatalog: query => req('GET', `/model-catalog?${new URLSearchParams(query)}`),
  refreshModelCatalog: query => req('POST', `/model-catalog/refresh?${new URLSearchParams(query)}`),
  sessionModels: (id, refresh = false) => req('GET', `/sessions/${encodeURIComponent(id)}/models${refresh ? '?refresh=true' : ''}`),
  switchSessionModel,
  providerSwitchRepositories: id => req('POST', `/sessions/${encodeURIComponent(id)}/provider-switch/repositories`),
  providerSwitchStatus: id => req('GET', `/sessions/${encodeURIComponent(id)}/provider-switch`),
  previewProviderSwitch: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/provider-switch/preview`, data),
  startProviderSwitch: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/provider-switch`, data),
  retryProviderSwitch: (id, requestId) => req('POST', `/sessions/${encodeURIComponent(id)}/provider-switch/retry`, { requestId }),
  cancelProviderSwitch: (id, requestId) => req('POST', `/sessions/${encodeURIComponent(id)}/provider-switch/cancel`, { requestId }),
  terminalAttachments: (id, fileIds) => req('POST', `/sessions/${encodeURIComponent(id)}/terminal-attachments`, { fileIds }),
  workspaceDiff: (id, comparison = 'base') => req('GET', `/sessions/${encodeURIComponent(id)}/diff?comparison=${encodeURIComponent(comparison)}`),
  sessionFileCapabilities: (id) => req('GET', `/sessions/${encodeURIComponent(id)}/files/capabilities`),
  reserveSessionFile: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/files/reserve`, data),
  uploadSessionFile,
  completeSessionFile: (id, fileId) => req('POST', `/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/complete`),
  browserUploads: id => req('GET', `/browser-uploads?includeSites=true&sessionId=${encodeURIComponent(id)}`),
  allowUploadSite: id => req('POST', `/browser-uploads/${encodeURIComponent(id)}/site`),
  removeUploadSite: id => req('DELETE', `/browser-uploads/sites/${encodeURIComponent(id)}`),
  decideBrowserUpload: (id, allow) => req('POST', `/browser-uploads/${encodeURIComponent(id)}`, { allow }),
  browserDownloads: id => req('GET', `/sessions/${encodeURIComponent(id)}/browser/downloads`),
  armBrowserDownload: (id, transferId) => transferId
    ? req('DELETE', `/sessions/${encodeURIComponent(id)}/browser/downloads/${encodeURIComponent(transferId)}`)
    : req('POST', `/sessions/${encodeURIComponent(id)}/browser/downloads`, {}),
  fileDeletions: id => req('GET', `/sessions/${encodeURIComponent(id)}/files/deletions`),
  listSessionFiles: (id, includeUsage = false) => req('GET', `/sessions/${encodeURIComponent(id)}/files${includeUsage ? '?includeUsage=true' : ''}`),
  // A url a <video> element can play from: it fetches ranges itself and cannot send our header.
  issueSessionFileStream: (id, fileId) => req('POST', `/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/stream`),
  sessionFileContentUrl: (id, fileId) => `/api/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/content`,
  deleteSessionFile: (id, fileId) => req('DELETE', `/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`),
  cancelSessionFileUpload: (id, fileId) => req('DELETE', `/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/upload`),
  getFilePresentation: (id) => req('GET', `/sessions/${encodeURIComponent(id)}/files/presentation`),
  setFilePresentation: (id, fileId) => req('PUT', `/sessions/${encodeURIComponent(id)}/files/presentation`, { fileId }),
  previewSchedule: (schedule, timeZone) => req('GET', '/sessions/schedule/preview?' + new URLSearchParams({ schedule, timeZone })),
  // `key` names this start, so that it can be asked for and repeated (lib/session-start.js).
  startFiles: id => req('GET', `/sessions/${encodeURIComponent(id)}/start-files`),
  decideStartFiles: (id, action, revision) => req('POST', `/sessions/${encodeURIComponent(id)}/start-files/${action}`, { revision }),
  uploadStartFile: (id, index, file) => uploadSessionFile({ kind: 'proxy', url: `/api/sessions/${encodeURIComponent(id)}/start-files/${index}` }, file),
  createSession: (data, { key, sending, files } = {}) => req('POST', files?.length ? '/sessions/with-files' : '/sessions',
    files?.length ? { session: data, files } : data, undefined, { sending, extra: key && { 'Idempotency-Key': key } }),
  createdSession: key => req('GET', `/sessions/created/${key}`),
  completeCreatedSession: key => req('POST', `/sessions/created/${key}`),
  createScheduleAgain: id => req('POST', `/sessions/${encodeURIComponent(id)}/schedule`),
  updateSession: (id, data) => req('PATCH', `/sessions/${id}`, data),
  duplicateSession: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/duplicate`, data),
  listSessionOrder: (signal, { stay } = {}) => req('GET', '/session-organization/order', undefined, signal, { stay }),
  setSessionOrder: sessionIds => req('PUT', '/session-organization/order', { sessionIds }),
  moveSessionProject: (id, projectId, { stopActiveRun = false } = {}) => req('POST', '/session-organization/' + encodeURIComponent(id) + '/project', { projectId, confirm: true, stopActiveRun }),
  listProjects: (signal, { stay } = {}) => req('GET', '/projects', undefined, signal, { stay }),
  createProject: (data) => req('POST', '/projects', data),
  updateProject: (id, data) => req('PATCH', `/projects/${encodeURIComponent(id)}`, data),
  deleteProject: (id) => req('DELETE', `/projects/${encodeURIComponent(id)}`),
  // Undoes a deletion that did not finish (docs/project-mcp-servers.md).
  keepProject: (id) => req('POST', `/projects/${encodeURIComponent(id)}/keep`),
  // Project shares (#409): one PUT adds or re-roles a subject, keyed by subjectType + subject.
  listProjectShares: (id) => req('GET', `/ee/projects/${encodeURIComponent(id)}/shares`),
  upsertProjectShare: (id, data) => req('PUT', `/ee/projects/${encodeURIComponent(id)}/shares`, data),
  deleteProjectShare: (id, subjectType, subject) => req('DELETE', `/ee/projects/${encodeURIComponent(id)}/shares/${encodeURIComponent(subjectType)}/${encodeURIComponent(subject)}`),
  findProjectShareRecipients: (id, query) => req('GET', `/ee/projects/${encodeURIComponent(id)}/shares/recipients?query=${encodeURIComponent(query)}`),
  sharedChats: () => req('GET', '/sessions/shared/chats'),
  sharedProjects: () => req('GET', '/sessions/shared/projects'),
  setProjectMessages: (id, enabled) => req('PUT', `/ee/projects/${encodeURIComponent(id)}/messages`, enabled),
  // The session follows its project again.
  resetSessionMessages: (id) => req('DELETE', `/ee/sessions/${encodeURIComponent(id)}/messages`),
  setSessionMessages: (id, enabled) => req('PUT', `/ee/sessions/${encodeURIComponent(id)}/messages`, enabled),
  listSessionShares: (id) => req('GET', `/ee/sessions/${encodeURIComponent(id)}/shares`),
  createShareUser: (id, data) => req('POST', `/ee/sessions/${encodeURIComponent(id)}/shares/users`, data),
  updateShareUser: (id, recipient, data) => req('PATCH', `/ee/sessions/${encodeURIComponent(id)}/shares/users/${encodeURIComponent(recipient)}`, data),
  deleteShareUser: (id, recipient) => req('DELETE', `/ee/sessions/${encodeURIComponent(id)}/shares/users/${encodeURIComponent(recipient)}`),
  // Group shares on a session (#630): keyed by group key, so "agenthub:ops" and the IdP's "ops" differ.
  listShareGroups: (id, query = '') => req('GET', `/ee/sessions/${encodeURIComponent(id)}/shares/groups?query=${encodeURIComponent(query)}`),
  upsertShareGroup: (id, data) => req('PUT', `/ee/sessions/${encodeURIComponent(id)}/shares/groups`, data),
  deleteShareGroup: (id, group) => req('DELETE', `/ee/sessions/${encodeURIComponent(id)}/shares/groups/${encodeURIComponent(group)}`),
  createShareLink: (id, data) => req('POST', `/ee/sessions/${encodeURIComponent(id)}/shares/links`, data),
  updateShareLink: (id, linkId, data) => req('PATCH', `/ee/sessions/${encodeURIComponent(id)}/shares/links/${encodeURIComponent(linkId)}`, data),
  deleteShareLink: (id, linkId) => req('DELETE', `/ee/sessions/${encodeURIComponent(id)}/shares/links/${encodeURIComponent(linkId)}`),
  updateMcpPolicy: (id, data) => req('PUT', `/ee/sessions/${encodeURIComponent(id)}/mcp-policy`, data),
  pauseAndResumeRuntimeImage: (id, version) => req('POST', `/sessions/${encodeURIComponent(id)}/pause-and-resume-runtime${version ? '?acceptSave=' + encodeURIComponent(version) : ''}`),
  applySessionResources: (id, version) => req('POST', `/sessions/${encodeURIComponent(id)}/apply-resources${version ? '?acceptSave=' + encodeURIComponent(version) : ''}`),
  resyncSessionSecrets: (id) => req('POST', `/sessions/${encodeURIComponent(id)}/resync-secrets`),
  updateRuntimeImage: (id) => req('POST', `/sessions/${encodeURIComponent(id)}/update-runtime`),
  resumeSession: (id) => req('POST', `/sessions/${id}/resume`),
  pauseSession: (id, version) => req('POST', `/sessions/${encodeURIComponent(id)}/pause${version ? '?acceptSave=' + encodeURIComponent(version) : ''}`),
  // Continue locally (docs/session-transfer.md): the answer carries a single-use link and commands.
  takeSessionLocal: (id, body) => req('POST', `/sessions/${id}/transfer/take-local`, body),
  sessionHandBackLink: (id, body) => req('POST', `/sessions/${id}/transfer/hand-back-link`, body),
  // Continues a finished autonomous session interactively; 409 while it runs or is not autonomous.
  convertSession: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/convert`, data),
  // Recent agent-to-agent messages sent to a session (read-only fleet inbox view).
  listSessionMessages: (id, offset = 0) => req('GET', `/sessions/${encodeURIComponent(id)}/messages?waiting=true&offset=${offset}`),
  // The owner messages their own session: {body, priority?, interrupt?} → {id, to, deliveredVia, reason?}.
  sendSessionMessage: (id, data) => req('POST', `/sessions/${encodeURIComponent(id)}/messages`, data),
  // "Send now" for a message still waiting for the agent (#261): pushed as priority.
  pushSessionMessage: (id, messageId, data) => req('POST', `/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/push`, data),
  // Pending tool-permission requests + in-app approval (mirrors the messenger buttons).
  listPermissions: (id) => req('GET', `/sessions/${encodeURIComponent(id)}/permissions`),
  // The "Needs you" inbox (#613): open decision requests of every session the user can see and the
  // pending tool approvals of their own sessions → {decisions, approvals}.
  needsYou: (signal, { stay } = {}) => req('GET', '/needs-you', undefined, signal, { stay }),
  // Answers a decision request: {option: <index>} or {text}. 409 = answered elsewhere, 403 = viewer.
  answerDecision: (id, answer) => req('POST', `/decisions/${encodeURIComponent(id)}/answer`, answer),
  listSessionDecisions: (id) => req('GET', `/sessions/${encodeURIComponent(id)}/decisions`),
  decidePermission: (id, reqId, decision) => req('POST', `/sessions/${encodeURIComponent(id)}/permissions/${encodeURIComponent(reqId)}`, { decision }),
  deleteSession: (id) => req('DELETE', `/sessions/${id}`),
  storeCredentials: (data) => req('PUT', '/credentials', data),
  // Which credential fields have a stored value (booleans only, never values) plus the git
  // token list as {id, kind, host} — never the tokens.
  getCredentialStatus: () => req('GET', '/credentials'),
  // Git PATs are a list keyed by host, not merge fields of storeCredentials: adding one for a
  // host that is already stored rotates that entry.
  addGitPat: (data) => req('POST', '/credentials/git-pats', data),
  deleteGitPat: (id) => req('DELETE', `/credentials/git-pats/${encodeURIComponent(id)}`),
  // Named secrets for sessions (docs/session-secrets.md): id, name, delivery and description come
  // back, never a value. Posting a name that exists updates it; a missing value keeps the stored one.
  listSecrets: () => req('GET', '/secrets'),
  upsertSecret: (data) => req('POST', '/secrets', data),
  deleteSecret: (id) => req('DELETE', `/secrets/${encodeURIComponent(id)}`),
  // What agents asked for (docs/session-secrets.md): open requests, and the owner's answer — a
  // stored secret granted to that one session, or a refusal.
  listSecretRequests: (sessionId) => req('GET', sessionId ? `/secret-requests?sessionId=${encodeURIComponent(sessionId)}` : '/secret-requests'),
  secretRequestHistory: (sessionId) => req('GET', `/secret-requests/history?sessionId=${encodeURIComponent(sessionId)}`),
  getSecretRequest: (id) => req('GET', `/secret-requests/${encodeURIComponent(id)}`),
  // With the secret itself it is stored and granted in one call, and nothing stays stored if the grant is refused (#330).
  provideSecretRequest: (id, secret) => req('POST', `/secret-requests/${encodeURIComponent(id)}/provide`, { secret }),
  refuseSecretRequest: (id) => req('POST', `/secret-requests/${encodeURIComponent(id)}/refuse`),
  // A subscription login is captured from a session by its runtime rather than typed in here,
  // so this is the only way to get rid of one that stopped working.
  deleteSubscriptionCredential: (agent) =>
    req('DELETE', `/credentials/subscription/${encodeURIComponent(agent)}`),
  // Stored provider logins as accounts, keyed by agent name ({ Claude: [...], Codex: [...] }):
  // label, identity and default marker — never the credential files themselves.
  listProviderAccounts: () => req('GET', '/credentials/accounts'),
  updateProviderAccount: (agent, id, data) =>
    req('PATCH', `/credentials/accounts/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`, data),
  addSetupToken: data => req('POST', '/credentials/accounts/claude/setup-tokens', data),
  replaceSetupToken: (id, data) => req('PUT', `/credentials/accounts/claude/${encodeURIComponent(id)}/setup-token`, data),
  deleteProviderAccount: (agent, id) =>
    req('DELETE', `/credentials/accounts/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`),
  // Chooses the git tokens of a session (one per host); a running pod takes them without a restart.
  switchSessionGitPats: (id, gitPatIds) =>
    req('PATCH', `/sessions/${encodeURIComponent(id)}/git-pats`, { gitPatIds }),
  // Moves a running Subscription session to another account; the pod restarts its agent with resume.
  switchSessionCredential: (id, credentialId) =>
    req('PATCH', `/sessions/${encodeURIComponent(id)}/credential`, { credentialId }),
  // GDPR: irreversibly deletes the caller's account and all its data.
  deleteAccount: (confirm) => req('DELETE', `/account?confirm=${encodeURIComponent(confirm)}`),
  // Personal API tokens for driving sessions remotely.
  listApiTokens: () => req('GET', '/tokens'),
  // Returns the plaintext token exactly once (in the `token` field). `allowedCredentials`
  // (optional) restricts what sessions created with the token may use — docs/credential-scopes.md.
  createApiToken: (name, allowedCredentials = null) =>
    req('POST', '/tokens', allowedCredentials ? { name, allowedCredentials } : { name }),
  // Replaces the restriction; null lifts it.
  updateApiToken: (id, allowedCredentials) => req('PATCH', `/tokens/${encodeURIComponent(id)}`, { allowedCredentials }),
  deleteApiToken: (id) => req('DELETE', `/tokens/${id}`),
  // Token/cost usage dashboard (fed by the agents' OpenTelemetry exporter).
  usageSummary: () => req('GET', '/usage/summary'),
  usagePeriods: params => req('GET', '/usage/periods?' + new URLSearchParams(params)),
  usageSessions: () => req('GET', '/usage/sessions'),
  // Personal monthly API budget (community feature).
  usageLimit: () => req('GET', '/usage/limit'),
  setUsageLimit: (limitUsd) => req('PUT', '/usage/limit', { limitUsd }),
  // Enterprise admin: usage limits (global/group/user) + group→role mapping. 402 without license.
  eeListLimits: () => req('GET', '/ee/admin/limits'),
  eeSetLimit: (data) => req('PUT', '/ee/admin/limits', data),
  eeDeleteLimit: (scope, target) => req('DELETE', `/ee/admin/limits/${encodeURIComponent(scope)}${target ? `?target=${encodeURIComponent(target)}` : ''}`),
  eeListGroups: () => req('GET', '/ee/admin/groups'),
  eeSetGroupRole: (group, role) => req('PUT', `/ee/admin/groups/${encodeURIComponent(group)}/role`, { role }),
  eeCreateGroup: name => req('POST', '/ee/admin/groups', { name }),
  eeDeleteGroup: group => req('DELETE', `/ee/admin/groups/${encodeURIComponent(group)}`),
  eeGroupMembers: group => req('GET', `/ee/admin/groups/${encodeURIComponent(group)}/members`),
  eeGroupMemberCandidates: (group, query) => req('GET', `/ee/admin/groups/${encodeURIComponent(group)}/candidates?query=${encodeURIComponent(query || '')}`),
  eeAddGroupMember: (group, owner) => req('PUT', `/ee/admin/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(owner)}`),
  eeRemoveGroupMember: (group, owner) => req('DELETE', `/ee/admin/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(owner)}`),
  // Effective allowlist for session selectors (empty store expands to all agents server-side).
  trailer: () => req("GET", "/session-defaults/trailer"),
  setTrailer: (enabled, instance) => req("PUT", "/session-defaults/trailer", { enabled, instance }),
  // What the person last chose per repository, { "host/path": used }.
  repositorySettings: () => req('GET', '/repository-settings'),
  rememberRepositorySettings: (repositories, used) => req('PUT', '/repository-settings', { repositories, used }),
  sessionDefaults: () => req('GET', '/session-defaults'),
  setSessionDefaults: autoApprove => req('PUT', '/session-defaults', { autoApprove }),
  setRepositorySettingsDefault: value => req('PUT', '/session-defaults/repository-settings', { value }),
  getAllowedAgents: () => req('GET', '/agents/allowed'),
  // Progress in the getting-started guide; 204 (null) for a user who never opened it.
  getOnboarding: () => req('GET', '/me/onboarding'),
  saveOnboarding: (state) => req('PUT', '/me/onboarding', state),
  // Enterprise admin: raw allowlist (empty = unrestricted). 402 without license; 403 if not admin.
  adminGetAllowedAgents: () => req('GET', '/admin/allowed-agents'),
  adminSetAllowedAgents: (agents) => req('PUT', '/admin/allowed-agents', { agents }),
  // Per-user Slack preferences.
  slackMe: () => req('GET', '/slack/me'),
  setSlackPrefs: (data) => req('PUT', '/slack/me', data),
  // Per-user Telegram/Signal chat settings.
  chatMe: () => req('GET', '/chat/me'),
  telegramLinkCode: () => req('POST', '/chat/telegram/link-code'),
  setTelegramPrefs: (data) => req('PUT', '/chat/telegram', data),
  unlinkTelegram: () => req('DELETE', '/chat/telegram'),
  // 204 = saved, 202 = verification code sent; throws with .status on 400/409/503.
  setSignalPrefs: (data) => reqStatus('PUT', '/chat/signal', data),
  // 204 = verified; throws with .status on 400 (invalid/expired) / 429 (too many attempts).
  verifySignal: (code) => reqStatus('POST', '/chat/signal/verify', { code }),
  // Admin area: license activation (stored in DB) + seat management.
  adminAccess: () => req('GET', '/admin/access'),
  adminOverview: () => req('GET', '/admin/overview'),
  activateLicense: (token) => req('POST', '/admin/license', { token }),
  // Starts a Stripe checkout on the license service; returns { url } to redirect to.
  startLicenseCheckout: (data) => req('POST', '/admin/license/checkout', data),
  // Self-service activation: pull this instance's token from the service by billing email
  // (matched against the instance key sent at checkout). Recovers a lost redirect/email.
  claimLicense: (email) => req('POST', '/admin/license/claim', { email }),
  // Fresh Stripe billing-portal session for the licensed email; returns { url }.
  openBillingPortal: () => req('POST', '/admin/billing-portal'),
  deactivateLicense: () => req('DELETE', '/admin/license'),
  setUserSeat: (owner, licensed) => req('PUT', `/admin/users/${encodeURIComponent(owner)}/license`, { licensed }),
  // Who is an admin and why; role 'admin' | 'user' | null (null = groups decide). 409 = last admin.
  adminRoles: () => req('GET', '/admin/roles'),
  // Handing API-key data to a team-login user (#501, docs/apikey-handover.md).
  adminHandover: () => req('GET', '/admin/handover'),
  previewHandover: (from, to, includeCredentials) => req('POST', '/admin/handover/preview', { from, to, includeCredentials }),
  applyHandover: (token) => req('POST', '/admin/handover/apply', { token }),
  setUserRole: (owner, role) => req('PUT', `/admin/users/${encodeURIComponent(owner)}/role`, { role }),
  adminRoleAudit: () => req('GET', '/admin/roles/audit'),
  // Personal library: MCP catalog (raw/api) + skills.
  mcpServers: () => req('GET', '/mcp-servers'),
  createMcpServer: (data) => req('POST', '/mcp-servers', data),
  createMcpServerFromApi: (data) => req('POST', '/mcp-servers/from-api', data),
  updateMcpServer: (id, data) => req('PUT', `/mcp-servers/${encodeURIComponent(id)}`, data),
  deleteMcpServer: (id) => req('DELETE', `/mcp-servers/${encodeURIComponent(id)}`),
  // Admin org MCP catalog (owner=__org__). Not license-gated.
  adminMcpServers: () => req('GET', '/admin/mcp-servers'),
  createAdminMcpServer: (data) => req('POST', '/admin/mcp-servers', data),
  updateAdminMcpServer: (id, data) => req('PUT', `/admin/mcp-servers/${encodeURIComponent(id)}`, data),
  deleteAdminMcpServer: (id) => req('DELETE', `/admin/mcp-servers/${encodeURIComponent(id)}`),
  skills: () => req('GET', '/skills'),
  skill: (id) => req('GET', `/skills/${encodeURIComponent(id)}`),
  createSkill: (data) => req('POST', '/skills', data),
  updateSkill: (id, data) => req('PUT', `/skills/${encodeURIComponent(id)}`, data),
  deleteSkill: (id) => req('DELETE', `/skills/${encodeURIComponent(id)}`),
  // Hybrid skill search (FTS + optional vector similarity on the server).
  searchSkills: (q, projectId) => req('GET', `/skills/search?q=${encodeURIComponent(q)}`
    + (projectId != null ? `&projectId=${encodeURIComponent(projectId)}` : '')),
  // Looking around: every readable library, and one page of skills ({ library, q, session, saved, sort, offset, limit }).
  skillLibraries: () => req('GET', '/skills/libraries'),
  browseSkills: (query = {}) => req('GET', `/skills/browse?${new URLSearchParams(Object.entries(query).filter(([, value]) => value || value === 0))}`),
  skillVersions: (id) => req('GET', `/skills/${encodeURIComponent(id)}/versions`),
  skillVersion: (id, version) => req('GET', `/skills/${encodeURIComponent(id)}/versions/${version}`),
  restoreSkillVersion: (id, version) => req('POST', `/skills/${encodeURIComponent(id)}/restore`, { version }),
  // Enterprise library sharing — throw with .status 402 without a license.
  // Known users for the sharing pickers (admin-only).
  libraryUsers: () => req('GET', '/ee/library/users'),
  librarySettings: () => req('GET', '/ee/library/settings'),
  setLibrarySettings: (data) => req('PUT', '/ee/library/settings', data),
  // kind: 'mcp-servers' | 'skills'
  libraryShares: (kind, id) => req('GET', `/ee/library/${kind}/${encodeURIComponent(id)}/shares`),
  setLibraryShares: (kind, id, data) => req('PUT', `/ee/library/${kind}/${encodeURIComponent(id)}/shares`, data),
  // Webhook triggers: inbound GitLab/GitHub MR/PR webhooks start autonomous sessions.
  listWebhookTriggers: () => req('GET', '/webhook-triggers'),
  // Returns { trigger, secret } — the plaintext secret is shown exactly once.
  createWebhookTrigger: (data) => req('POST', '/webhook-triggers', data),
  deleteWebhookTrigger: (id) => req('DELETE', `/webhook-triggers/${encodeURIComponent(id)}`),
  // Git OAuth providers / connections.
  gitProviders: () => req('GET', '/git/providers'),
  gitConnectUrl: (providerId) => req('GET', `/git/connect/${providerId}`),
  gitDisconnect: (providerId) => req('DELETE', `/git/connections/${providerId}`),
  gitProjects: (provider, q) => req('GET', `/git/projects?provider=${encodeURIComponent(provider)}&q=${encodeURIComponent(q || '')}`),
  async getTranscript(id) {
    const res = await send(`/api/sessions/${id}/transcript`, { headers: await authHeaders() })
    if (res.status === 401) handle401()
    return res.ok ? res.text() : ''
  },
  // The Workspace conversation's page: role-tagged entries from the provider's own transcript, or the
  // cleaned scrollback as text when there is none. `offset` is the previous page's nextOffset.
  getConversation: (id, offset, max) =>
    req('GET', `/sessions/${encodeURIComponent(id)}/conversation${conversationQuery(offset, max)}`)
}
function conversationQuery(offset, max) {
  const query = new URLSearchParams()
  if (offset !== undefined) query.set('offset', offset)
  if (max !== undefined) query.set('max', max)
  return query.size ? `?${query}` : ''
}
export const getSharedConversation = (token, offset, max) =>
  sharedReq(`/shared/${encodeURIComponent(token)}/conversation${conversationQuery(offset, max)}`)
export const getSharedFileCapabilities = (token) => sharedReq(`/shared/${encodeURIComponent(token)}/files/capabilities`)
export const sharedFileDeletions = token => sharedReq(`/shared/${encodeURIComponent(token)}/files/deletions`)
export const listSharedSessionFiles = (token, includeUsage = false) => sharedReq(`/shared/${encodeURIComponent(token)}/files${includeUsage ? '?includeUsage=true' : ''}`)
export const getSharedFilePresentation = (token) => sharedReq(`/shared/${encodeURIComponent(token)}/files/presentation`)
export const sharedSessionFileContentUrl = (token, fileId) => `/api/shared/${encodeURIComponent(token)}/files/${encodeURIComponent(fileId)}/content`
export const getSessionFileContent = (id, fileId) =>
  fileContent(`/sessions/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}/content`, true)
export const getSharedSessionFileContent = (token, fileId) =>
  fileContent(`/shared/${encodeURIComponent(token)}/files/${encodeURIComponent(fileId)}/content`, false)
export const sharedTerminalUrl = (token) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/shared/${encodeURIComponent(token)}/terminal`

// WebSocket URL including the token (browser WebSockets cannot set headers).
async function wsUrl(id, kind) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const t = await getToken()
  const q = t ? `?access_token=${encodeURIComponent(t)}` : ''
  return `${proto}://${location.host}/ws/sessions/${encodeURIComponent(id)}/${kind}${q}`
}

// The selected agent's shared terminal.
export const terminalUrl = (id) => wsUrl(id, 'terminal')
export const resizeBrowserViewport = (id, width, height) => req('PUT', `/sessions/${encodeURIComponent(id)}/browser/viewport`, { width, height })
export const pasteBrowserClipboard = (id, text) => req('POST', `/sessions/${encodeURIComponent(id)}/browser/clipboard/paste`, { text })
export const copyBrowserClipboard = (id, cut) => req('POST', `/sessions/${encodeURIComponent(id)}/browser/clipboard/copy`, { cut })
export const pasteSharedBrowserClipboard = (token, text) => sharedReq(`/shared/${encodeURIComponent(token)}/browser/clipboard/paste`, 'POST', { text })
export const copySharedBrowserClipboard = (token, cut) => sharedReq(`/shared/${encodeURIComponent(token)}/browser/clipboard/copy`, 'POST', { cut })
export const browserUrl = (id) => wsUrl(id, 'browser')
// Server push for "something about this session changed". Async like the other session sockets
// because the access token travels in the query string.
export const sessionEventsUrl = (id) => wsUrl(id, 'events')
export const sharedSessionEventsUrl = (token) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/shared/${encodeURIComponent(token)}/events`
export const sharedBrowserUrl = (token) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/shared/${encodeURIComponent(token)}/browser`
export async function getSharedSession(token) {
  const res = await send(`/api/shared/${encodeURIComponent(token)}/session`)
  if (!res.ok) throw await responseError(res)
  return res.json()
}
export async function getSharedTranscript(token) {
  const res = await send(`/api/shared/${encodeURIComponent(token)}/transcript`)
  if (!res.ok) throw await responseError(res)
  return res.text()
}

// An interactive bash shell in the same pod.
export const shellUrl = (id) => wsUrl(id, 'shell')

export const getSharedWorkspaceDiff = (token, comparison = 'base') => sharedReq(`/shared/${encodeURIComponent(token)}/diff?comparison=${encodeURIComponent(comparison)}`)

export const browserDialog = (id, token, body) => token
  ? sharedReq(`/shared/${encodeURIComponent(token)}/browser/dialog`, 'POST', body)
  : req('POST', `/sessions/${encodeURIComponent(id)}/browser/dialog`, body)
