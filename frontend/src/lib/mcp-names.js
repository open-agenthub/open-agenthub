// The same rule as LibraryValidation.ValidateNewMcpServerName and common/mcp-names.js (docs/mcp-server-names.md).
const inSession = name => name.replace(/[^A-Za-z0-9-]+/g, '_').replace(/^_|_$/g, '')

/** Why a new name cannot be saved, or ''. A name that is saved already stays valid. */
export function mcpNameProblem(name, savedName) {
  const value = name.trim()
  if (!value || value === savedName) return ''
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return 'Use only letters (a to z), digits, “.”, “-” and “_”.'
  if (!/[A-Za-z0-9]/.test(value)) return 'Use at least one letter or digit.'
  if (value.includes('__')) return 'Two underscores in a row are not possible.'
  return ''
}

/** Another server whose name becomes the same in a session, or null. */
export function sameNameInSession(name, servers, ownId) {
  const value = name.trim()
  if (!value) return null
  return servers.find(server => server.id !== ownId && server.name !== value && inSession(server.name) === inSession(value))?.name ?? null
}
