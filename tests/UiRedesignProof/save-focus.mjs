// "Recent progress may not be saved", refused with the keyboard: the focus goes back to the button that asked.
// Needs only the frontend (npx vite): the hub's answers are below, nothing is stored.
//   UI=http://127.0.0.1:5173 PLAYWRIGHT_FROM=<file next to node_modules> OUT=<prefix for pictures> node save-focus.mjs
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM)('playwright')
const { UI, OUT } = process.env
const now = new Date().toISOString()
const s = { id: 's1', title: 'First', phase: 'Running', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', uiMode: 'terminal', accessRole: 'Owner', createdAt: now, lastActivityAt: now, repos: [], projectId: 'p1', secretsPendingRestart: true, outdatedImage: true }
const project = (id, name) => ({ id, name, accessRole: 'Owner', secretIds: [] })
const known = { config: { authority: '', authMode: 'oidc', version: '', gitEnabled: false, browserEnabled: true }, sessions: [s], 'sessions/s1': s, 'sessions/shared': [], projects: [project('p1', 'Alpha'), project('p2', 'Beta')],
  'needs-you': { decisions: [], approvals: [] }, 'admin/access': { isAdmin: false }, 'agents/allowed': { agents: ['Claude'] }, 'credentials/accounts': {}, credentials: { anthropicApiKey: true }, 'session-defaults': { autoApprove: true }, 'mcp-servers': [], secrets: [],
  'me/onboarding': { version: 1, done: [], demoSessionIds: [] } }
let fail = 0
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fail++ }
const browser = await chromium.launch()
for (const W of [1280, 390]) {
  const page = await browser.newPage({ viewport: { width: W, height: 844 }, hasTouch: W < 760, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6000)
  page.on('pageerror', e => check(false, `${W}: page error ${e}`))
  const accepted = []
  await page.route('**/api/**', async route => {
    const r = route.request(), url = new URL(r.url()), name = url.pathname.replace(/^\/api\//, '')
    if (r.method() === 'POST' && name.endsWith('/update-runtime')) return route.fulfill({ status: 409, json: { code: 'runtime_update_confirmation_required', error: 'busy' } })
    if (r.method() === 'POST' && /\/(pause|apply-resources|pause-and-resume-runtime)$/.test(name)) {
      // Slow enough that the browser has drawn the disabled button before the question opens.
      await new Promise(done => setTimeout(done, 250))
      if (url.searchParams.has('acceptSave')) { accepted.push(name); return route.fulfill({ status: 500, json: { error: 'The pod did not stop' } }) }
      return route.fulfill({ status: 409, json: { code: 'save_confirmation_required', version: 'v1', error: 'The save could not be confirmed.' } })
    }
    if (r.method() === 'PATCH') return route.fulfill({ json: s })
    return route.fulfill({ json: known[name] ?? (/files$/.test(name) ? { files: [] } : []) })
  })
  await page.routeWebSocket(/\/sessions\/s1\//, () => {})
  const at = () => page.evaluate(() => { const e = document.activeElement; return e === document.body ? 'BODY' : `${e.tagName} ${e.getAttribute('aria-label') || e.textContent.trim().replace(/\s+/g, ' ').slice(0, 40)}` })
  const question = page.locator('dialog[open]', { hasText: 'Recent progress may not be saved' })
  // Opened by the keyboard, left with `key`; the focus has to be on `button` again and Enter has to ask again.
  async function refuse(what, button, key) {
    await button.focus()
    await page.keyboard.press('Enter')
    await question.waitFor()
    check(await at() === 'BUTTON Keep running', `${W} ${what}: the question starts on Keep running`)
    await page.keyboard.press(key)
    await question.waitFor({ state: 'hidden' }); await page.waitForTimeout(300)
    check(await button.evaluate(e => e === document.activeElement), `${W} ${what}, ${key}: focus is on the button again (${await at()})`)
  }
  const open = async path => { await page.goto(UI + path); await page.waitForTimeout(1200) }
  const menu = page.locator('button[aria-label^="Session actions"]:visible')
  await open('/s/s1')
  if (W > 760) {
    for (const key of ['Escape', 'Enter']) await refuse('Pause', page.locator('button[aria-label="Pause"]:visible').first(), key)
  } else {
    await menu.focus(); await page.keyboard.press('Enter')
    await page.locator('[data-menu-pause]').focus(); await page.keyboard.press('Enter')
    await question.waitFor(); await page.keyboard.press('Escape'); await page.waitForTimeout(300)
    check(await menu.evaluate(e => e === document.activeElement), `${W} Pause in the menu: focus is on the menu's button (${await at()})`)
  }
  // Restart for changed secrets asks twice: the first press arms the button.
  for (const key of ['Escape', 'Enter']) {
    const restart = page.locator('[data-secret-restart]:visible').first()
    if (!await restart.count()) { await page.locator('button:visible', { hasText: 'session problem' }).or(page.locator('button[aria-label*="session problem"]:visible')).first().click() }
    await restart.focus(); await page.keyboard.press('Enter')
    await refuse('Restart for secrets', restart, key)
  }
  await page.keyboard.press('Escape'); await page.waitForTimeout(200)
  await menu.focus(); await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Update now' }).focus(); await page.keyboard.press('Enter')
  for (const key of ['Escape', 'Enter']) await refuse('Update', page.getByRole('button', { name: 'Pause and resume now' }), key)
  if (W > 760) {
    await page.locator('button[aria-label^="More session actions"]').first().focus(); await page.keyboard.press('Enter')
    await page.getByRole('button', { name: /Organize/ }).first().focus(); await page.keyboard.press('Enter')
    await page.locator('#move-project').selectOption('p2')
    const move = page.locator('[data-confirm-move]')
    for (const key of ['Escape', 'Enter']) await refuse('Move', move, key)
    // Accepted, but the hub refuses: the error is there and the button can be pressed again.
    await move.focus(); await page.keyboard.press('Enter'); await question.waitFor()
    await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); await page.waitForTimeout(700)
    check(accepted.length === 1 && await move.evaluate(e => e === document.activeElement), `${W} Move anyway, refused by the hub: focus is on the button (${await at()})`)
    if (OUT) await page.screenshot({ path: `${OUT}-move.png` })
  }
  if (process.env.LOOK) { await page.screenshot({ path: `${OUT}-${W}.png` }); console.log(await page.locator('button:visible').evaluateAll(all => all.map(b => b.getAttribute('aria-label') || b.textContent.trim().slice(0, 30)))) }
  await page.close()
}
await browser.close()
console.log(fail ? `${fail} failed` : 'all passed')
process.exit(fail ? 1 : 0)
