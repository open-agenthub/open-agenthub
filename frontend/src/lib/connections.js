// What the Connections page says about each agent, Git account, tool and chat app (#783).
//
// A row is { id, name, state, text, action, tab }. `state` is one of
//   on       something is stored or linked
//   off      nothing is
//   problem  the hub knows that it does not work any more
//   unknown  the hub could not be asked
// The texts say what the hub knows and no more: it stores a key without trying it, so a row reads
// "API key stored", never "Signed in".
import { accountLimitLabel, accountsFor, filterAgentOptions, isAccountExhausted } from './agent.js'

const NOT_LOADED = 'Could not be loaded'
const unknown = row => ({ ...row, state: 'unknown', text: NOT_LOADED, action: 'Open' })

const subscriptionField = { Claude: 'claudeSubscription', Codex: 'codexSubscription', Cursor: 'cursorSubscription', OpenClaw: 'openclawSubscription', OpenCode: 'opencodeSubscription' }
const keyFields = {
  Claude: ['anthropicApiKey'], Codex: ['openAiApiKey'], Cursor: ['cursorApiKey'], OpenCode: ['openCodeApiKey'],
  // OpenClaw has no key of its own; it runs on one of these.
  OpenClaw: ['anthropicApiKey', 'openAiApiKey', 'cursorApiKey']
}
const keyOwner = { anthropicApiKey: 'Anthropic', openAiApiKey: 'OpenAI', cursorApiKey: 'Cursor' }

/**
 * @param {object|null} status credential status, null when it could not be loaded
 * @param {object|null} accounts provider accounts by agent, null when they could not be loaded
 * @param {string[]} allowed agents this person may use; empty = all
 */
export function agentRows(status, accounts, allowed) {
  return filterAgentOptions(allowed).map(({ value, label }) => {
    const row = { id: value, name: label, tab: 'credentials' }
    if (!status) return unknown(row)
    const logins = accountsFor(accounts, value)
    const keys = keyFields[value].filter(field => status[field])
    const keyText = !keys.length ? '' : value === 'OpenClaw'
      ? `Uses your ${keys.map(field => keyOwner[field]).join(', ')} API key` : 'API key stored'
    const usable = logins.filter(login => !login.needsLogin)
    // One refused login among several, or next to a key, still leaves the agent able to work.
    if (logins.length && !usable.length) {
      const text = `The sign-in is no longer accepted${keyText ? `. ${keyText}` : ''}`
      return { ...row, state: keyText ? 'on' : 'problem', text, action: 'Manage' }
    }
    const signedIn = logins.length || status[subscriptionField[value]]
    if (!signedIn && !keyText) return { ...row, state: 'off', text: 'Not connected', action: 'Connect' }
    const parts = []
    if (signedIn) {
      parts.push(usable.length > 1 ? `${usable.length} subscription accounts` : 'Subscription sign-in stored')
      if (usable.length && usable.every(isAccountExhausted)) {
        parts.push(usable.length > 1 ? 'all at limit' : accountLimitLabel(usable[0]))
      }
      const refused = logins.length - usable.length
      if (refused) parts.push(`${refused} no longer accepted`)
    }
    if (keyText) parts.push(keyText)
    return { ...row, state: 'on', text: parts.join(' · '), action: 'Manage' }
  })
}

export const kindName = { github: 'GitHub', gitlab: 'GitLab', forgejo: 'Forgejo' }

/** @param {object[]|null} providers Git providers of this hub, null when they could not be loaded */
export function codeRows(providers, status, gitEnabled) {
  const rows = []
  if (gitEnabled && !providers) rows.push(unknown({ id: 'providers', name: 'Git accounts', tab: 'account' }))
  for (const provider of providers || []) {
    const row = { id: `provider-${provider.id}`, name: provider.displayName, tab: 'account', provider }
    if (provider.needsSignIn) rows.push({ ...row, state: 'problem', text: 'The sign-in is no longer accepted', action: 'Sign in again', signIn: true })
    else if (provider.connected) rows.push({ ...row, state: 'on', text: provider.username ? `Connected as ${provider.username}` : 'Connected', action: 'Manage' })
    else rows.push({ ...row, state: 'off', text: 'Not connected', action: 'Connect', signIn: true })
  }
  if (!status) return [...rows, unknown({ id: 'tokens', name: 'Access tokens and SSH key', tab: 'credentials' })]
  const pats = status.gitPats || []
  for (const pat of pats) {
    // Two tokens of one server differ only in their label, so the button has to name it.
    const shared = pats.filter(other => other.host === pat.host).length > 1
    const label = pat.label || (shared ? 'unlabelled' : '')
    rows.push({ id: `token-${pat.id}`, name: pat.host, label: [pat.host, label].filter(Boolean).join(', '), tab: 'credentials', state: 'on', action: 'Manage',
      text: [`${kindName[pat.kind] || 'Git'} access token stored`, label].filter(Boolean).join(' · ') })
  }
  if (status.sshPrivateKey) rows.push({ id: 'ssh', name: 'SSH key', tab: 'credentials', state: 'on', text: 'Key stored', action: 'Manage' })
  return rows
}

/** @param {object[]|null} servers the MCP servers this person can use, null when not loaded */
export function toolRows(servers, browserEnabled) {
  const browser = browserEnabled
    ? { id: 'browser', name: 'Browser', state: 'on', text: 'Ready for tasks that need web pages' }
    : { id: 'browser', name: 'Browser', state: 'off', text: 'Switched off on this hub' }
  if (!servers) return [browser, unknown({ id: 'mcp', name: 'MCP servers', tab: 'mcp' })]
  return [browser,
    ...servers.map(server => ({ id: `mcp-${server.id}`, name: server.name, tab: 'mcp', state: 'on',
      text: server.description || 'MCP server', action: 'Manage' })),
    { id: 'mcp-new', name: 'Own MCP server', tab: 'mcp', state: 'off', text: 'Any address or command', action: 'Add' }]
}

const NOT_SET_UP = 'Not set up on this hub. An administrator can do that.'
const muted = 'Linked, but messages are switched off'

/**
 * @param {object|null} chat Telegram and Signal state, null when it could not be loaded
 * @param {object|null} slack Slack state, null when it could not be loaded
 */
export function messageRows(chat, slack, config) {
  const row = (id, name) => ({ id, name, tab: 'notifications' })
  const app = (base, enabled, state, linked, text) => {
    if (!enabled) return { ...base, state: 'off', text: NOT_SET_UP, action: 'How to set up', docs: 'chat' }
    if (!state) return unknown(base)
    if (!linked) return { ...base, state: 'off', text: 'Not connected', action: 'Connect' }
    return { ...base, state: 'on', text: state.enabled ? text : muted, action: 'Manage' }
  }
  const telegram = chat?.telegram, signal = chat?.signal
  const signalRow = app(row('signal', 'Signal'), config.signalEnabled, signal, signal?.verified, 'Questions and approvals')
  if (config.signalEnabled && signal?.number && !signal.verified) {
    Object.assign(signalRow, { text: 'Number not confirmed yet', action: 'Confirm' })
  }
  let slackRow
  if (!config.slackEnabled) slackRow = { ...row('slack', 'Slack'), state: 'off', text: 'Part of the Enterprise edition. Not set up on this hub.', action: 'See edition', edition: true }
  // The hub reports no Slack target for someone who switched the messages off, linked or not.
  else if (slack && !slack.enabled) slackRow = { ...row('slack', 'Slack'), state: 'off', text: 'Messages are switched off', action: 'Settings' }
  else slackRow = app(row('slack', 'Slack'), true, slack, slack?.connected, 'Questions and approvals')
  return [
    app(row('telegram', 'Telegram'), config.telegramEnabled, telegram, telegram?.linked, telegram?.forum ? 'Questions and approvals, in your group' : 'Questions and approvals'),
    signalRow, slackRow
  ]
}

// Upper and lower case as the hub compares them (OrdinalIgnoreCase): letter by letter, and never a
// special letter with a plain one. A page that finds another token than the hub sends the wrong
// expectation, and every further attempt is refused as well: "Σ" and "ς" are the same label there,
// "ß" and "ss" or "ı" and "i" are not.
const foldCase = text => Array.from(text, c => {
  const upper = c.toUpperCase()
  return upper.length === c.length && !(c > '\x7f' && upper <= '\x7f') ? upper : c
}).join('')

/** The stored token a new one would replace: the hub keeps one per host and label. */
export function replacedToken(status, host, label = '') {
  const wanted = foldCase(host.trim()), name = foldCase(label.trim())
  return (status?.gitPats || []).find(pat => foldCase(pat.host) === wanted && foldCase(pat.label || '') === name) || null
}
