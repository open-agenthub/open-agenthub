// The MCP servers a project gives to its sessions (docs/project-mcp-servers.md).
const REASONS = {
  deleted: 'deleted',
  unshared: 'no longer shared with you',
  secret: 'its secret cannot be read, enter it again in your library',
  config: 'its saved configuration cannot be read'
}

/** Said wherever a server is taken away: stopping its use at once is only possible where the access was given. */
export const MCP_CUT_OFF = 'Running sessions keep it until they restart. To cut off access at once, change the credential at the provider.'

/** Whether the name is only the one the project remembers: the owner cannot read the entry any more. */
export const isLastKnownName = problem => problem === 'deleted' || problem === 'unshared'

export function mcpProblemText(problem) {
  const lastKnown = isLastKnownName(problem.reason) ? ' (last known name)' : ''
  const server = problem.own ? 'An MCP server selected for this routine' : `Project MCP server “${problem.name}”${lastKnown}`
  // Neither is a fault of the server: nothing in the library would repair it.
  if (problem.reason === 'schedule')
    return `${server} does not reach this routine: it was created before projects had MCP servers. Create the routine again to add it.`
  if (problem.reason === 'limited')
    return `${server} is not given to this session: the session that started it did not have it. Moving this session to a project yourself lifts that.`
  // Not "was not added": what a running session or a routine still holds is another matter, said below the list.
  return `${server} cannot be used: ${REASONS[problem.reason] || 'reason unknown'}.`
}

/** The short form for the server's own row. */
export const mcpProblemLabel = reason => REASONS[reason] || 'cannot be used'
