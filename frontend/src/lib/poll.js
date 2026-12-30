export const POLL_MS = 5000
const POLL_MAX_MS = 60_000

/** The pause before the next look at the hub: five seconds, and longer with every failure in a row. */
export function pollDelay(failures) {
  return failures > 1 ? Math.min(POLL_MAX_MS, POLL_MS * 2 ** (failures - 1)) : POLL_MS
}

/**
 * The one notice about lists that could not be loaded, or null. `sessions` and `projects` count the
 * failures in a row, `loaded` says whether there is a list on the page at all.
 */
export function loadProblem({ sessions, projects, loaded, projectsLoaded, signedOut }) {
  if (signedOut) return { text: 'Your sign-in has expired. Sign in again to load your sessions.', action: 'Sign in' }
  if (sessions && !loaded) return { text: 'Your sessions could not be loaded. Trying again…', action: 'Try now' }
  // One missed look is normal while the hub restarts, and the list on the page is seconds old.
  if (sessions > 1) return { text: 'Your sessions could not be refreshed, so this list may be out of date. Trying again…', action: 'Try now' }
  if (projects && !projectsLoaded) return { text: 'Your projects could not be loaded, so their sessions are listed without them. Trying again…', action: 'Try now' }
  if (projects > 1) return { text: 'Your projects could not be refreshed. Trying again…', action: 'Try now' }
  return null
}
