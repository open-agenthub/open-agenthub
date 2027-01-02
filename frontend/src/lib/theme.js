import { ref } from 'vue'

// The colour theme (#609): what the user chose and what the page shows. The choice lives in
// localStorage, like the preferred interface, because it has to be known before the first paint:
// public/theme-boot.js reads this same key synchronously in <head>. A server-side profile value
// arrives only after sign-in and an API round trip, and every page load would show the dark
// theme first and then switch.
export const THEME_KEY = 'agenthub.theme'
export const THEME_OPTIONS = [
  { key: 'system', label: 'System', hint: 'Follow your operating system’s light or dark setting' },
  { key: 'light', label: 'Light' },
  { key: 'dark', label: 'Dark' }
]

const DARK_QUERY = '(prefers-color-scheme: dark)'

export function themePreference() {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    return THEME_OPTIONS.some(option => option.key === saved) ? saved : 'system'
  } catch { return 'system' }
}

function systemTheme() {
  try { return window.matchMedia?.(DARK_QUERY).matches === false ? 'light' : 'dark' } catch { return 'dark' }
}

// "system" with no answer from the browser stays dark, the theme the app had before there was a
// choice, so nobody's screen changes without them asking for it.
export function resolveTheme(preference = themePreference()) {
  return preference === 'light' || preference === 'dark' ? preference : systemTheme()
}

export const activeTheme = ref(typeof document === 'undefined' ? 'dark' : resolveTheme())

export function applyTheme(preference = themePreference()) {
  const theme = resolveTheme(preference)
  document.documentElement.dataset.theme = theme
  activeTheme.value = theme
  return theme
}

export function saveThemePreference(value) {
  if (!THEME_OPTIONS.some(option => option.key === value)) throw new Error('Choose a supported theme.')
  // Applied before it is stored: a browser that refuses storage still shows the choice for this
  // visit, and the caller reports that it will not survive a reload.
  applyTheme(value)
  localStorage.setItem(THEME_KEY, value)
}

let watching = false
// A user on "system" whose OS switches at sunset gets the page switched with it, without a reload.
export function watchSystemTheme() {
  if (watching || typeof window === 'undefined' || !window.matchMedia) return
  watching = true
  const query = window.matchMedia(DARK_QUERY)
  const follow = () => { if (themePreference() === 'system') applyTheme('system') }
  query.addEventListener?.('change', follow)
  // Another tab that changed the choice: follow it, so two windows never disagree.
  window.addEventListener('storage', event => { if (event.key === THEME_KEY) applyTheme() })
}

// xterm draws on a canvas and takes literal colours, not CSS variables. The light palette
// replaces the ANSI colours that a CLI assumes sit on black: its yellow and white would vanish on
// a light background. minimumContrastRatio then lifts any colour a CLI sends as RGB until it
// reaches 4.5:1 against the cell's background, which no fixed palette can do.
const DARK_TERMINAL = {
  background: '#0E1030', foreground: '#DDE0FA', cursor: '#F2F3FF', cursorAccent: '#0E1030',
  selectionBackground: '#4A5194'
}
const LIGHT_TERMINAL = {
  background: '#F8F9FF', foreground: '#15183D', cursor: '#15183D', cursorAccent: '#F8F9FF',
  selectionBackground: '#D8DFFF', selectionForeground: '#15183D',
  black: '#15183D', red: '#b3352a', green: '#1b7140', yellow: '#7d5000',
  blue: '#2746E6', magenta: '#8a3aa6', cyan: '#0f6874', white: '#5A5E86',
  brightBlack: '#52567D', brightRed: '#a8231a', brightGreen: '#196a3c', brightYellow: '#714800',
  brightBlue: '#1B35BE', brightMagenta: '#7a2f94', brightCyan: '#0c5c66', brightWhite: '#2F3360'
}

export function terminalTheme(theme = activeTheme.value) {
  return { ...(theme === 'light' ? LIGHT_TERMINAL : DARK_TERMINAL) }
}

export const TERMINAL_MIN_CONTRAST = 4.5

// A saved project marker keeps the chosen colour across themes.
export const projectColors = [
  ['Blue', '#2563eb'], ['Green', '#15803d'], ['Purple', '#9333ea'],
  ['Orange', '#c2410c'], ['Red', '#dc2626'], ['Gray', '#64748b']
]
