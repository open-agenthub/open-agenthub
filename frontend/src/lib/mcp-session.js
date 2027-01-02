// A session's own MCP configuration (.mcp.json) as drafts for the form, and back (#1001).
import { configOf, createDraft, unchanged, untouched } from './mcp-draft.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
function parse(text) { try { return JSON.parse(text) } catch { return undefined } }

/** One draft per server, or null when the text is not a configuration the form can hold without losing something. */
export function readDocument(text) {
  if (!text?.trim()) return []
  const document = parse(text)
  if (!isObject(document) || !isObject(document.mcpServers ?? {})) return null
  const servers = Object.entries(document.mcpServers ?? {})
  if (!servers.every(([, config]) => isObject(config))) return null
  return servers.map(([name, config]) => createDraft({ name, text: JSON.stringify(config) }))
}

/** What stands beside the servers. It stays stored, and sessions leave it out (docs/mcp-runtime-entries.md). */
export function besideServers(text) {
  const document = parse(text || '{}')
  return isObject(document) ? Object.keys(document).filter(key => key !== 'mcpServers') : []
}

/** The text to store: the one it came from as long as it says the same, and '' without servers and anything else. */
export function writeDocument(drafts, original) {
  const before = parse(original || '{}')
  const base = isObject(before) ? before : {}
  // A server whose JSON is being typed has no configuration yet; the form does not let it be saved.
  const servers = Object.fromEntries(drafts.filter(one => !untouched(one)).map(one => [unchanged(one) ? one.name : one.name.trim(), configOf(one) ?? {}]))
  const document = { ...base, mcpServers: servers }
  if (!Object.keys(servers).length && !Object.keys(document).some(key => key !== 'mcpServers')) return ''
  return same(base, document) ? original : JSON.stringify(document, null, 2)
}
