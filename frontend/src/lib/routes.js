export function sharedTokenFromPath(pathname) {
  const match = String(pathname || '').match(/^\/shared\/([^/]+)\/?$/)
  if (!match) return null
  try { return decodeURIComponent(match[1]) } catch { return match[1] }
}

// Pages of the shell with an address of their own (#783), so a reload or a bookmark lands on them
// again. New task, edit and share have none: they are forms over a session or an empty draft.
const PAGE_PATHS = { sessions: '/sessions', routines: '/routines', skills: '/skills', usage: '/usage', guide: '/getting-started' }
export function pagePath(page) { return PAGE_PATHS[page] || null }
export function pageFromPath(pathname) {
  const path = String(pathname || '').replace(/\/$/, '')
  // An open skill has an address below its page; SkillsPage reads the rest of it.
  if (/^\/skills\/[^/]+$/.test(path)) return 'skills'
  return Object.keys(PAGE_PATHS).find(page => PAGE_PATHS[page] === path) || null
}

// Settings tabs by URL segment. The lists live here rather than in SettingsView so that the
// URL parser and the subnav agree on what a valid tab is — an unknown segment must fall back
// to the default instead of rendering an empty settings body.
export const SETTINGS_DEFAULT_TAB = 'credentials'
export const PERSONAL_SETTINGS_TABS = ['connections', 'profile', 'interface', 'account', 'credentials', 'secrets', 'mcp-connect', 'mcp', 'skills', 'notifications', 'tokens', 'webhooks']
export const ADMIN_SETTINGS_TABS = ['users', 'session-defaults', 'org-mcp', 'limits', 'groups', 'billing', 'license']

export function isSettingsTab(tab) {
  return PERSONAL_SETTINGS_TABS.includes(tab) || ADMIN_SETTINGS_TABS.includes(tab)
}

export function isAdminSettingsTab(tab) {
  return ADMIN_SETTINGS_TABS.includes(tab)
}

export function settingsPath(tab) {
  return `/settings/${isSettingsTab(tab) ? tab : SETTINGS_DEFAULT_TAB}`
}

// Returns the tab a settings URL points at, or null when the path is not a settings page.
// `/account` stays an alias: the backend's git OAuth callback redirects there, and changing
// that redirect would break instances whose backend is upgraded separately from the frontend.
export function settingsTabFromPath(pathname) {
  const path = String(pathname || '')
  if (path === '/account' || path === '/account/') return 'account'
  // The page's own address in the 1.40.0 release candidates, before it became a settings tab (#826).
  if (path === '/connections' || path === '/connections/') return 'connections'
  const match = path.match(/^\/settings(?:\/([^/]*))?\/?$/)
  if (!match) return null
  return isSettingsTab(match[1]) ? match[1] : SETTINGS_DEFAULT_TAB
}
