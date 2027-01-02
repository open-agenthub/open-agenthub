// The entry being edited, as a form or as JSON (#1001). One draft holds both, so that changing the view,
// or the kind of server, never costs what was typed.
import { emptyForm, formObstacle, fromForm, toForm } from './mcp-entry.js'
import { mcpNameProblem } from './mcp-names.js'

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const parse = text => { try { return JSON.parse(text) } catch { return undefined } }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const NO_JSON = 'Config is not valid JSON.'

let drafts = 0

/** `text` is a stored entry and is sent back unchanged when nothing changed; `config` one just pasted. */
export function createDraft({ name = '', description = '', text = '', config = null } = {}) {
  const base = config || (text ? parse(text) : {})
  // The id is for the page: what it remembers about one draft must not reach the next one in the same place.
  const draft = { id: ++drafts, name, savedName: text ? name : undefined, description, initial: text, base: isObject(base) ? base : {}, view: 'form', form: emptyForm(), json: '', held: null, include: true, errors: {} }
  if (base === undefined || formObstacle(base)) { draft.view = 'json'; draft.json = text || JSON.stringify(config, null, 2) }
  else draft.form = toForm(base)
  return draft
}

/** The entry as it stands, or undefined while its JSON cannot be read. */
export function configOf(draft) {
  if (draft.view === 'form') return fromForm(draft.form, draft.base)
  const value = parse(draft.json)
  return isObject(value) ? value : undefined
}

/** What is stored: the text it came as when it still says the same. */
export function textOf(draft) {
  const config = configOf(draft)
  if (draft.initial && same(config, parse(draft.initial))) return draft.initial
  return draft.view === 'json' ? draft.json : JSON.stringify(config)
}

export function untouched(draft) {
  return !draft.name.trim() && !draft.description.trim() && !draft.json.trim() && same(draft.form, { ...emptyForm(), via: draft.form.via })
}

export function showJson(draft) {
  if (draft.view === 'json') return
  draft.json = untouched({ ...draft, name: '', description: '' }) ? '' : JSON.stringify(configOf(draft), null, 2)
  draft.held = { json: draft.json, form: draft.form }
  draft.view = 'json'
  draft.errors = {}
}

/** Back to the form; false, with the reason in errors.config, when the JSON does not fit one. */
export function showForm(draft, via) {
  if (draft.view === 'json') {
    const held = draft.held
    if (draft.json !== held?.json) {
      const blank = !draft.json.trim()
      const value = blank ? {} : parse(draft.json)
      const reason = value === undefined ? `${NO_JSON} Correct it here; nothing is lost.` : formObstacle(value)
      if (reason) { draft.errors = { config: value === undefined ? reason : `${reason} It can only be edited as JSON.` }; return false }
      const form = blank ? emptyForm() : toForm(value)
      if (held) {
        // The JSON has no place for a value without a name, nor for the other kind of server.
        for (const list of ['headers', 'env']) form[list].push(...held.form[list].filter(row => !row.name.trim() && row.value))
        const rest = form.via === 'address' ? ['command', 'args', 'env'] : ['url', 'headers']
        for (const key of rest) form[key] = held.form[key]
      }
      draft.base = value
      draft.form = form
    } else draft.form = held.form
    draft.view = 'form'
    draft.json = ''
    draft.held = null
  }
  if (via) draft.form.via = via
  draft.errors = {}
  return true
}

/** Fills draft.errors and says whether there are none. Order is the order on the page. */
export function validate(draft) {
  const errors = {}
  const name = draft.name.trim()
  if (!name) errors.name = 'Name is required.'
  else if (mcpNameProblem(name, draft.savedName)) errors.name = mcpNameProblem(name, draft.savedName)
  else if (name.length > 64) errors.name = 'Use at most 64 characters.'
  if (draft.view === 'json') {
    const value = parse(draft.json)
    if (value === undefined) errors.config = NO_JSON
    else if (!isObject(value)) errors.config = 'Config must be a single JSON object — one server entry like {"type":"http","url":"…"}.'
    else if ('mcpServers' in value) errors.config = 'This is a whole configuration. Put it into the field "Paste a configuration" of a new server.'
  } else {
    const form = draft.form
    if (form.via === 'address') {
      let url
      try { url = new URL(form.url.trim()) } catch { /* Reported below. */ }
      if (!form.url.trim()) errors.url = 'Address is required.'
      else if (!url || !/^https?:$/.test(url.protocol)) errors.url = 'Enter an address that starts with https:// or http://.'
    } else if (!form.command.trim()) errors.command = 'Command is required.'
    const list = form.via === 'address' ? 'headers' : 'env'
    const seen = new Set()
    form[list].forEach((row, index) => {
      const key = row.name.trim()
      if (!key && row.value) errors[`${list}.${index}`] = 'This value needs a name.'
      else if (key && seen.has(key)) errors[`${list}.${index}`] = `"${key}" is there twice.`
      seen.add(key)
    })
  }
  draft.errors = errors
  return !Object.keys(errors).length
}

/** The variable a session secret for this server is suggested to have. */
export function secretName(name) {
  const middle = String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return ['MCP', middle, 'TOKEN'].filter(Boolean).join('_')
}
