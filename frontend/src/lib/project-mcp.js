// The MCP servers a project gives to its sessions (docs/project-mcp-servers.md).
const REASONS = {
  deleted: 'deleted',
  unshared: 'no longer shared with you',
  secret: 'its secret cannot be read, enter it again in your library',
  config: 'its saved configuration cannot be read'
}

export function mcpProblemText(problem) {
  // Not a fault of the server: nothing in the library would repair it.
  if (problem.reason === 'schedule')
    return `Project MCP server “${problem.name}” does not reach this routine: it was created before projects had MCP servers. Create the routine again to add it.`
  return `Project MCP server “${problem.name}” was not added: ${REASONS[problem.reason] || 'it cannot be used'}.`
}

/** The short form for the server's own row. */
export const mcpProblemLabel = reason => REASONS[reason] || 'cannot be used'
