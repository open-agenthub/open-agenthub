// The real frontend with the design of #1103 put in while it is served: no product file is changed.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const frontend = fileURLToPath(new URL('../../frontend', import.meta.url)), here = fileURLToPath(new URL('.', import.meta.url))
const vue = (await import(createRequire(frontend + '/package.json').resolve('@vitejs/plugin-vue'))).default
function put(code, from, to) { if (code.split(from).length !== 2) throw new Error(`not found once: ${from}`); return code.replace(from, () => to) }
const note = `const tokenNote = a => a?.kind !== 'setup-token' ? '' : a.needsLogin ? 'setup token, no longer accepted' : 'setup token' + (a.expiresAt ? (Date.parse(a.expiresAt) < Date.now() ? ', expired' : Date.parse(a.expiresAt) < Date.now() + 30 * 864e5 ? ', expires ' + new Date(a.expiresAt).toLocaleDateString('en', { day: 'numeric', month: 'short' }) : '') : '')\n`
const EDITS = {
  'src/components/CredentialsDialog.vue': code => put(put(code, "import ProviderAccountsPane from './ProviderAccountsPane.vue'", `import ProviderAccountsPane from '/@fs${here}AccountsPane.vue'`), 'Captured when you sign in during an Interactive session and reused by later sessions.', 'Your sign-ins from Interactive sessions, and Claude setup tokens. Later sessions reuse them.'),
  'src/lib/agent.js': code => put(put(code, '/** "Work — me@example.com', note + '/** "Work — me@example.com'), "const identity = [account.email, account.organization].filter(Boolean).join(' · ')\n  return", "const identity = [account.email, account.organization, tokenNote(account)].filter(Boolean).join(' · ')\n  return")
}
export default { root: frontend, configFile: false, cacheDir: process.env.CACHE_DIR,
  plugins: [{ name: 'design', enforce: 'pre', transform(code, id) { const key = Object.keys(EDITS).find(k => id === `${frontend}/${k}`); return key ? EDITS[key](code) : null } }, vue()],
  resolve: { alias: { vue: frontend + '/node_modules/vue' } },
  server: { port: 5173, strictPort: true, host: '127.0.0.1', fs: { allow: [frontend, here] }, proxy: { '/api': 'http://127.0.0.1:8080', '/ws': { target: 'ws://127.0.0.1:8080', ws: true } } } }
