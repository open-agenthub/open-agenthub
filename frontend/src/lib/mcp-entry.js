// One MCP server entry between its JSON and the form that edits it (#1001, docs/design/mcp-form.md), and
// what people paste from a server's README. A snippet is only ever read here: nothing in it is run,
// fetched or followed.

// What the hub takes (LibraryValidation.MaxMcpConfigBytes).
export const MAX_SNIPPET = 64_000
const MAX_SERVERS = 50
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const copy = value => JSON.parse(JSON.stringify(value))
const isAddress = text => /^https?:\/\/\S+$/i.test(text)

// ------------------------------------------------------------------ pasted text

// README snippets carry comments and trailing commas that JSON does not allow. Both are dropped
// outside of strings only: "https://…" holds two slashes that are no comment.
function relaxed(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      const start = i
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++
      out += text.slice(start, i + 1)
    } else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n' }
    else if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 1 }
    else if ((c === '}' || c === ']') && /,\s*$/.test(out.slice(-200))) out = out.replace(/,\s*$/, '') + c
    else out += c
  }
  return out
}
function parsed(text) {
  // The inside of an object, as many READMEs print it: "name": { … }
  for (const candidate of [text, relaxed(text), relaxed(`{${text}}`)]) {
    try { return JSON.parse(candidate) } catch { /* The next way of reading it. */ }
  }
  return undefined
}

/** A name for a server that came without one, from its address: "https://mcp.example.com/sse" is "example". */
export function nameFromUrl(url) {
  try {
    const parts = new URL(url).hostname.split('.')
    const part = parts.slice(0, -1).filter(p => !/^(www|mcp|api|app)$/i.test(p)).at(-1) || parts[0]
    return cleanName(part)
  } catch { return '' }
}
export const cleanName = name => String(name || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/_{2,}/g, '_').replace(/^-+|-+$/g, '').slice(0, 64)

/**
 * Reads pasted text into { servers: [{ name, givenName, config }], ignored: [text], error }. Takes a whole
 * configuration (mcpServers, or servers as some editors call it), one entry, several named ones, or
 * a plain address, with or without a Markdown fence.
 */
export function readSnippet(input) {
  const nothing = error => ({ servers: [], ignored: [], error })
  let text = String(input ?? '').trim()
  if (!text) return nothing('')
  if (text.length > MAX_SNIPPET) return nothing(`This is longer than ${MAX_SNIPPET.toLocaleString('en')} characters. Paste only the part with the MCP servers.`)
  const fence = /```[\w-]*\n([\s\S]*?)```/.exec(text)
  if (fence) text = fence[1].trim()
  if (isAddress(text)) return { servers: [{ name: nameFromUrl(text), givenName: '', config: { type: 'http', url: text } }], ignored: [], error: '' }
  const value = parsed(text)
  if (value === undefined) return nothing('This could not be read as JSON or as an address. Your text is still here; you can also fill in the form.')
  if (!isObject(value)) return nothing('No MCP server found in it. Expected an address or a JSON object.')

  const ignored = []
  let group = null
  for (const [holder, path] of [[value, ''], [isObject(value.mcp) ? value.mcp : null, 'mcp.']]) {
    if (!holder || group) continue
    const key = ['mcpServers', 'servers'].find(name => isObject(holder[name]))
    if (!key) continue
    group = holder[key]
    for (const other of Object.keys(holder)) if (other !== key) ignored.push(path + other)
    if (path) for (const other of Object.keys(value)) if (other !== 'mcp') ignored.push(other)
  }
  if (!group && ('command' in value || 'url' in value || 'serverUrl' in value || 'httpUrl' in value)) {
    return { servers: [one('', value)], ignored, error: '' }
  }
  group ??= value
  const servers = []
  for (const [name, config] of Object.entries(group)) {
    if (!isObject(config) || !['command', 'url', 'serverUrl', 'httpUrl'].some(key => key in config)) ignored.push(name)
    else if (servers.length >= MAX_SERVERS) ignored.push(name)
    else servers.push(one(name, config))
  }
  if (!servers.length) return nothing('No MCP server found in it: an entry needs a "url" or a "command".')
  return { servers, ignored, error: '' }
}
function one(name, given) {
  const config = copy(given)
  // Two editors' own names for the address.
  for (const key of ['serverUrl', 'httpUrl']) if (typeof config[key] === 'string' && !('url' in config)) { config.url = config[key]; delete config[key] }
  return { name: cleanName(name) || nameFromUrl(config.url), givenName: name, config }
}

// ------------------------------------------------------------------ form

const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const stringValues = value => isObject(value) && Object.values(value).every(item => typeof item === 'string')
const rows = value => Object.entries(value || {}).map(([name, item]) => ({ name, value: item }))

/** Why an entry cannot be shown as a form without losing something, or ''. */
export function formObstacle(config) {
  if (!isObject(config)) return 'It has to be one JSON object.'
  if ('url' in config && 'command' in config) return 'It has both an address and a command.'
  for (const key of ['url', 'command']) if (key in config && typeof config[key] !== 'string') return `"${key}" is not text.`
  if ('args' in config && !strings(config.args)) return 'An argument is not text.'
  if ((config.args || []).some(arg => /[\r\n]/.test(arg))) return 'An argument has more than one line.'
  for (const key of ['headers', 'env']) if (key in config && !stringValues(config[key])) return `A value in "${key}" is not text.`
  for (const key of ['headers', 'env']) if (Object.keys(config[key] || {}).some(name => !name || name !== name.trim())) return `A name in "${key}" is empty or has spaces around it.`
  return ''
}

export function emptyForm() { return { via: 'address', url: '', headers: [], command: '', args: '', env: [] } }

export function toForm(config) {
  return { ...emptyForm(), via: 'command' in config ? 'command' : 'address', url: config.url || '', headers: rows(config.headers),
    command: config.command || '', args: (config.args || []).join('\n'), env: rows(config.env) }
}

const OF_ADDRESS = ['url', 'headers', 'envHeaders', 'bearerTokenEnvVar']
const OF_COMMAND = ['command', 'args', 'env']
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const filled = list => Object.fromEntries(list.filter(row => row.name.trim()).map(row => [row.name.trim(), row.value]))

/**
 * The entry the form stands for, on top of the one it was opened with: a field the form does not
 * show stays, and one that was not changed keeps its place and its spelling.
 */
export function fromForm(form, original = {}) {
  const out = copy(original)
  const put = (key, value, empty) => {
    if (key in out ? same(out[key], value) : empty) return
    // An emptied list goes, one that came empty stays.
    if (empty) delete out[key]
    else out[key] = value
  }
  const address = form.via === 'address'
  if (address === 'command' in original || !('url' in original || 'command' in original)) {
    // Another kind of server, or a new one: the old kind's fields would make it ambiguous.
    for (const key of address ? OF_COMMAND : OF_ADDRESS) delete out[key]
    if (address) return { type: 'http', ...without(out, ['type']), url: form.url.trim(), ...some('headers', filled(form.headers)) }
    return { ...without(out, ['type']), command: form.command.trim(), ...some('args', argList(form.args)), ...some('env', filled(form.env)) }
  }
  if (address) { put('url', form.url === original.url ? form.url : form.url.trim(), false); const h = filled(form.headers); put('headers', h, !Object.keys(h).length) }
  else {
    put('command', form.command === original.command ? form.command : form.command.trim(), false)
    const args = form.args === (original.args || []).join('\n') ? original.args || [] : argList(form.args)
    put('args', args, !args.length)
    const env = filled(form.env)
    put('env', env, !Object.keys(env).length)
  }
  return out
}
const argList = text => text.split('\n').map(line => line.trim()).filter(Boolean)
const without = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
const some = (key, value) => Object.keys(value).length ? { [key]: value } : {}

/** Fields the form keeps but does not show. */
export function otherFields(config) {
  return Object.keys(config || {}).filter(key => ![...OF_ADDRESS.slice(0, 2), ...OF_COMMAND, 'type'].includes(key))
}

// ------------------------------------------------------------------ what is left to do

// Bounded, and only the beginning is looked at: this runs on every key, and an endless "your your" took seconds.
const LOOK_AT = 2000
const PLACEHOLDER = [
  /\$\{[^}]{0,80}\}/, /<[A-Za-z][^<>\n]{0,80}>/, /\{\{[^}]{0,80}\}\}/,
  /\byour[-_ ]?[a-z0-9_ -]{0,60}(?:key|token|secret|password|id|url|name|path|user|host|domain|org|workspace)\b/i,
  /(?:change|replace)[-_ ]?(?:me|with)|insert[-_ ]?your|x{4,}/i, /\/path\/to\//i, /(?:^|[-_])\.\.\.$|^…$|…$/
]
export function placeholderIn(text) {
  const start = String(text ?? '').slice(0, LOOK_AT)
  for (const pattern of PLACEHOLDER) { const found = pattern.exec(start); if (found) return found[0] }
  return ''
}
/** The session variable a whole value refers to, "Bearer ${NAME}" included, or ''. */
export function referenceIn(value) {
  return /^(?:[A-Za-z]+\s+)?\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(String(value ?? '').trim())?.[1] || ''
}

/** What the person still has to type. A reference in a header is not: a secret fills it. */
export const toFillIn = config => placeholders(config).filter(item => !(config?.url && referenceIn(item.text)))

/** Everything in an entry that still looks like an example, as { where, text }. Nothing is judged wrong. */
export function placeholders(config) {
  const found = []
  const look = (where, value) => { const text = typeof value === 'string' ? placeholderIn(value) : ''; if (text) found.push({ where, text }) }
  look('Address', config?.url)
  look('Command', config?.command)
  if (Array.isArray(config?.args)) config.args.forEach((arg, index) => look(`Argument ${index + 1}`, arg))
  for (const key of ['headers', 'env']) for (const [name, value] of Object.entries(isObject(config?.[key]) ? config[key] : {})) {
    look(name, value)
    if (value === '') found.push({ where: name, text: 'empty' })
  }
  return found
}

// ------------------------------------------------------------------ what an agent makes of it

const KNOWN = new Set(['type', 'command', 'args', 'env', 'url', 'headers', 'envHeaders', 'bearerTokenEnvVar', 'enabled', 'enabledTools', 'disabledTools', 'disabled', 'autoApprove', 'alwaysAllow'])
/** An address some agents complete from a variable of the session. */
export const hasVariable = text => /\$\{[^}]+\}/.test(text || '')
export const STRICT_AGENTS = 'Codex, Cursor and OpenClaw'
const asksFor = value => typeof value === 'string' ? value.includes('${input:') : value !== null && typeof value === 'object' && Object.entries(value).flat().some(asksFor)

/** Whether no agent gets the server, because it asks for a value the way an editor does. */
export const asksForInput = (config, name = '') => config?.disabled !== true && asksFor([name, config])

/**
 * Why sessions of the strict agents start without this server, as [{ id, text }]. Their runtimes leave out an
 * entry they cannot read (docs/mcp-runtime-entries.md); mcp-entry.test.js holds this list against them.
 */
export function leftOutBecause(config) {
  const problems = []
  const add = (id, text) => problems.push({ id, text })
  if (!isObject(config) || config.disabled === true) return problems
  const extra = Object.keys(config).filter(key => !KNOWN.has(key))
  if (extra.length) add('fields', `Unknown field${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}.`)
  if ('disabled' in config && typeof config.disabled !== 'boolean') add('shape', '"disabled" has to be true or false.')
  const type = config.type === 'streamable-http' ? 'http' : config.type
  if (type !== undefined && type !== ('command' in config ? 'stdio' : 'http')) add('type', `The type "${String(config.type).slice(0, 40)}" is not supported.`)
  const headers = Object.entries(isObject(config.headers) ? config.headers : {})
  for (const [key, value] of headers) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) add('header', `"${key}" is not a header name.`)
    else if (value === '') add('empty', `"${key}" is empty.`)
    else if (key.toLowerCase() === 'authorization' && !/^Bearer \$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) add('authorization', 'The Authorization header holds the token itself.')
  }
  if (new Set(headers.map(([key]) => key.toLowerCase())).size < headers.length) add('header', 'Two headers have the same name.')
  for (const [key, value] of Object.entries(isObject(config.env) ? config.env : {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) add('variable', `"${key}" is not a variable name.`)
    else if (value === '') add('empty', `"${key}" is empty.`)
  }
  if (typeof config.url === 'string') {
    try { const url = new URL(config.url); if (url.username || url.password) add('url', 'The address contains a user name or password.') } catch { if (hasVariable(config.url)) add('url', 'They cannot read an address with ${…} in this place.') }
  }
  return problems
}
