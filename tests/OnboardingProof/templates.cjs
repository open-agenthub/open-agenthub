// The #700 additions to the getting-started guide on the real backend, in the session browser:
// ready-made tasks by job, the "every weekday at 8:00" toggle through New session into a real
// scheduled session (and its CronJob on the rig's kube-apiserver), the glossary toggletips, the
// "Where to find my answer tomorrow" shortcut to Home, the suggested path and the example result
// row. Every screen is measured for horizontal overflow and for controls under 44 px (phone) or
// 24 px (desktop), and every open glossary card for staying inside the window.
//
// Run: NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://<pod-ip>:5173 \
//      KUBE_URL=https://127.0.0.1:16443 KUBE_TOKEN=admintoken NODE_EXTRA_CA_CERTS=<k8s rig>/ca.crt \
//      OUT=<dir> USER_NAME=dave [TZ_NAME=Europe/Berlin] [THEMES=light,dark] [WIDTHS=1440,768,390] node templates.cjs
// The browser's time zone is pinned (TZ_NAME) so the 8:00 → UTC conversion is a known value.
// Use a user without stored credentials: the script first records the "no saved sign-in" note,
// then stores a fake Anthropic API key (a Kubernetes secret on the rig) and creates the session.
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const UI = process.env.UI, OUT = process.env.OUT, USER_NAME = process.env.USER_NAME || 'dave'
const TZ_NAME = process.env.TZ_NAME || 'Europe/Berlin'
const THEMES = (process.env.THEMES || 'light,dark').split(',')
const WIDTHS = (process.env.WIDTHS || '1440,768,390').split(',').map(Number)
const HEIGHT = { 1440: 900, 768: 1024, 390: 844 }
fs.mkdirSync(OUT, { recursive: true })
const results = []
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function measure(page, width) {
  return page.evaluate(min => {
    const doc = document.scrollingElement
    // The guide, the bar over a page it opened, and New session's choice controls (#654). Text
    // inputs are measured for height only: their width is the column's.
    const targets = [...document.querySelectorAll([
      '[data-onboarding-guide] button', '[data-onboarding-guide] summary', '[data-onboarding-guide] a', '[data-onboarding-guide] label.choice',
      '[data-guide-return] button', '.embed-inner button', '.embed-inner summary', '.embed-inner select', '.embed-inner input:not([type=checkbox]):not([type=radio])'
    ].join(','))].filter(el => el.offsetParent !== null)
    const label = el => (el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName).trim().slice(0, 40)
    const small = targets
      .map(el => { const r = el.getBoundingClientRect(); return { text: label(el), w: Math.round(r.width), h: Math.round(r.height), field: el.matches('input, select') } })
      .filter(r => r.h < min || (!r.field && r.w < min))
    // Occlusion: a target whose centre is on screen must be what a tap there hits.
    // A control scrolled under a sticky header or footer is not covered: scrolling reaches it.
    const pinned = node => { for (let n = node; n && n !== document.body; n = n.parentElement) { const p = getComputedStyle(n).position; if (p === 'sticky' || p === 'fixed') return true } return false }
    const covered = targets.filter(el => {
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        if (!/(auto|scroll|hidden)/.test(getComputedStyle(n).overflowY)) continue
        const c = n.getBoundingClientRect()
        if (y < c.top || y > c.bottom || x < c.left || x > c.right) return false
      }
      const hit = document.elementFromPoint(x, y)
      if (!hit || el.contains(hit) || hit.contains(el)) return false
      if (hit.closest('[data-glossary-pop]')) return !el.closest('[data-glossary]')
      return !pinned(hit) && !hit.closest('.guide-head, .guide-foot, [data-guide-return], .phone-bar')
    }).map(el => ({ text: label(el), by: (document.elementFromPoint(el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2, el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)?.closest('[data-glossary-pop], [class]')?.className || '').toString().slice(0, 40) }))
    const pops = [...document.querySelectorAll('[data-glossary-pop]')].map(el => {
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left), right: Math.round(r.right), inside: r.left >= 0 && r.right <= window.innerWidth }
    })
    return { overflowX: doc.scrollWidth > window.innerWidth + 1, targets: targets.length, small, covered, pops }
  }, width <= 760 ? 44 : 24)
}

(async () => {
  const browser = await chromium.connectOverCDP(process.env.CDP)
  const ctx = browser.contexts()[0]
  for (const extra of ctx.pages().slice(1)) await extra.close()
  const page = ctx.pages()[0] || await ctx.newPage()
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: TZ_NAME })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('response', r => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url()}`) })

  async function shot(name, theme, width, { full = false } = {}) {
    await sleep(250)
    const file = `${String(results.length).padStart(3, '0')}-${theme}-${width}-${name}.png`
    await page.screenshot({ path: path.join(OUT, file), fullPage: full })
    const m = await measure(page, width)
    results.push({ file, theme, width, name, ...m })
    const bad = m.overflowX || m.small.length || m.covered.length || m.pops.some(p => !p.inside)
    console.log(`${bad ? 'WARN' : 'ok  '} ${file} (${m.targets} targets)${m.overflowX ? ' overflow-x' : ''}${m.small.length ? ' small:' + JSON.stringify(m.small) : ''}${m.covered.length ? ' covered:' + JSON.stringify(m.covered) : ''}${m.pops.some(p => !p.inside) ? ' pop-outside:' + JSON.stringify(m.pops) : ''}`)
  }
  async function view(theme, width) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: HEIGHT[width] || 900, deviceScaleFactor: 1, mobile: width <= 760 })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: width <= 760 })
    await page.evaluate(t => localStorage.setItem('agenthub.theme', t), theme).catch(() => {})
  }
  async function guide() {
    await page.goto(UI + '/getting-started')
    await page.waitForSelector('[data-onboarding-guide]')
    // The guide reads the stored credentials after it opens; the sign-in note depends on them.
    await page.waitForLoadState('networkidle').catch(() => {})
    await sleep(400)
  }
  const scrollTo = sel => page.locator(sel).first().evaluate(el => el.scrollIntoView({ block: 'start' }))

  await page.goto(UI + '/__identity/keys')
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() })
  await page.goto(UI + '/')
  await page.waitForLoadState('networkidle').catch(() => {})
  const signIn = page.getByRole('button', { name: 'Sign in' })
  if (await signIn.isVisible().catch(() => false)) await signIn.click()
  const userLink = page.getByRole('link', { name: `Sign in as ${USER_NAME}` })
  // isVisible does not wait, whatever timeout it is given.
  if (await userLink.waitFor({ timeout: 8000 }).then(() => true, () => false)) await userLink.click()
  await page.waitForSelector('[data-sidebar]', { timeout: 30000 })
  await sleep(1000)

  // Keyboard (light, 1440): Tab reaches the glossary word, Enter opens it, Escape closes it and
  // leaves the guide open; a second Escape on the first screen skips the guide as before.
  await view('light', 1440)
  await guide()
  const keys = {}
  keys.firstPath = await page.locator('[data-guide-path]').first().getAttribute('data-guide-path')
  keys.suggestedOn = await page.locator('[data-guide-suggested]').evaluate(el => el.closest('[data-guide-path]').getAttribute('data-guide-path'))
  let hops = 0
  for (; hops < 12; hops++) {
    await page.keyboard.press('Tab')
    if (await page.evaluate(() => !!document.activeElement?.closest('[data-glossary]'))) break
  }
  keys.tabsToGlossary = hops + 1
  keys.focusedTerm = await page.evaluate(() => document.activeElement?.closest('[data-glossary]')?.getAttribute('data-glossary'))
  keys.focusVisible = await page.evaluate(() => document.activeElement?.matches(':focus-visible'))
  await page.keyboard.press('Enter'); await sleep(150)
  keys.openAfterEnter = await page.locator('[data-glossary-pop]').count()
  keys.popText = (await page.locator('[data-glossary-pop]').first().innerText().catch(() => '')).slice(0, 80)
  await shot('keys-glossary-open', 'light', 1440)
  await page.keyboard.press('Escape'); await sleep(150)
  keys.afterEscape = { pop: await page.locator('[data-glossary-pop]').count(), guide: await page.locator('[data-onboarding-guide]').count(),
    focusStays: await page.evaluate(() => !!document.activeElement?.closest('[data-glossary]')) }
  await page.keyboard.press('Escape'); await sleep(300)
  keys.secondEscape = { guide: await page.locator('[data-onboarding-guide]').count() }
  results.push({ name: 'keyboard', ...keys })
  console.log('keyboard:', JSON.stringify(keys))

  // Mouse hover: opens, and the pointer can move onto the card without it closing.
  await guide()
  const term = page.locator('[data-glossary="agent"] button')
  const box = await term.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await sleep(150)
  const hover = { openOnHover: await page.locator('[data-glossary-pop]').count() }
  const popBox = await page.locator('[data-glossary-pop]').boundingBox()
  await page.mouse.move(box.x + box.width / 2, popBox.y + 6, { steps: 6 }); await sleep(150)
  await page.mouse.move(popBox.x + popBox.width / 2, popBox.y + popBox.height / 2, { steps: 6 }); await sleep(150)
  hover.stillOpenOnCard = await page.locator('[data-glossary-pop]').count()
  await page.mouse.move(5, 5); await sleep(150)
  hover.closedAfterLeaving = (await page.locator('[data-glossary-pop]').count()) === 0
  results.push({ name: 'hover', ...hover })
  console.log('hover:', JSON.stringify(hover))

  // A ready-made task, every weekday at 8:00, through New session into a real scheduled session.
  await guide()
  await scrollTo('[data-guide-template="personal"]')
  await page.click('[data-guide-template="personal"] [data-guide-template-weekday]')
  await shot('template-weekday-note-no-login', 'light', 1440)
  const needsLoginBefore = await page.locator('[data-guide-template-needs-login]').count()
  // A scheduled run cannot sign in by itself; the backend fails it without a stored credential.
  // Store a (fake) API key for this user through the app's own API module, as Settings does.
  await page.evaluate(async () => { const m = await import('/src/api.js'); await m.api.storeCredentials({ anthropicApiKey: 'sk-ant-proof-not-a-real-key' }) })
  await guide()
  await scrollTo('[data-guide-template="personal"]')
  await page.click('[data-guide-template="personal"] [data-guide-template-weekday]')
  await shot('template-weekday-note', 'light', 1440)
  const needsLoginAfter = await page.locator('[data-guide-template-needs-login]').count()
  const note = await page.locator('[data-guide-template-schedule-note]').innerText()
  await page.click('[data-guide-template-start="personal"]')
  await page.waitForSelector('[data-submit]')
  await sleep(800)
  const form = {
    needsLoginBefore, needsLoginAfter,
    note,
    title: await page.locator('[data-new-title]').inputValue(),
    mode: (await page.locator('[data-when][aria-pressed="true"]').innerText()).trim(),
    schedule: `${await page.locator('[data-routine-repeat]').inputValue()} at ${await page.locator('[data-routine-time]').inputValue()}`,
    localHint: await page.locator('[data-new-schedule-local]').innerText(),
    prompt: (await page.locator('textarea.task').inputValue()).slice(0, 60)
  }
  // The form says by itself that a scheduled run needs a stored login; with only a key stored,
  // the person picks "API key", as here.
  form.readinessSubscription = (await page.locator('[data-readiness]').innerText().catch(() => '')).trim()
  form.unattendedNote = (await page.locator('[data-new-unattended-login]').innerText().catch(() => '')).trim()
  form.placeholderSelected = await page.evaluate(() => { const el = document.activeElement; return el?.matches('[data-new-task]') ? el.value.slice(el.selectionStart, el.selectionEnd) : null })
  // Starting with a login the run cannot use, or with [placeholders] left, is refused before the request.
  await page.click('[data-submit]'); await sleep(300)
  form.refusedLogin = { alert: (await page.locator('[role="alert"]').innerText().catch(() => '')).trim(), url: new URL(page.url()).pathname }
  if (!await page.locator('[data-new-more]').evaluate(e => e.open)) await page.click('[data-new-more] > summary')
  await page.click('[data-auth-option="ApiKey"]')
  form.readinessApiKey = (await page.locator('[data-readiness]').innerText().catch(() => '')).trim()
  await page.click('[data-submit]'); await sleep(300)
  form.refusedPlaceholders = { alert: (await page.locator('[role="alert"]').innerText().catch(() => '')).trim(), url: new URL(page.url()).pathname }
  await page.fill('#new-task-text', 'Check the price of the 1.7 l kettle at two shops I name in the first run. Compare the same product variant and delivery destination. Do not buy anything.')
  await page.locator('[data-new-schedule-local]').scrollIntoViewIfNeeded()
  await shot('new-session-from-template', 'light', 1440)
  await page.click('[data-submit]')
  await page.waitForURL(/\/s\//, { timeout: 30000 }).catch(() => {})
  await sleep(1500)
  const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/')[2] || '')
  form.sessionId = sessionId
  if (process.env.KUBE_URL && sessionId) {
    const res = await fetch(`${process.env.KUBE_URL}/apis/batch/v1/namespaces/agenthub-sessions/cronjobs`, { headers: { Authorization: `Bearer ${process.env.KUBE_TOKEN}` } })
    const list = await res.json()
    const cj = (list.items || []).find(c => JSON.stringify(c.metadata).includes(sessionId))
    form.phase = await page.evaluate(async id => { const m = await import('/src/api.js'); const all = await m.api.listSessions(); const s = all.find(x => x.id === id); return s && { phase: s.phase, failureReason: s.failureReason, authMode: s.authMode, title: s.title } }, sessionId)
    form.cronJob = cj ? { name: cj.metadata.name, schedule: cj.spec.schedule, timeZone: cj.spec.timeZone } : { found: false, status: res.status, count: (list.items || []).length }
  }
  results.push({ name: 'template-to-scheduled-session', ...form })
  console.log('template → session:', JSON.stringify(form))

  // Cancel from a guide task, then the plain "New task": empty, Now, no bar.
  await guide()
  await scrollTo('[data-guide-template="sales"]')
  await page.click('[data-guide-template="sales"] [data-guide-template-weekday]')
  await page.click('[data-guide-template-start="sales"]')
  await page.waitForSelector('[data-submit]')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.waitForSelector('[data-onboarding-guide]')
  const handoff = { backInGuide: true }
  await page.locator('button[data-new-task]:visible').first().click()
  await page.waitForSelector('[data-submit]'); await sleep(500)
  handoff.task = await page.locator('#new-task-text').inputValue()
  handoff.mode = (await page.locator('[data-when][aria-pressed="true"]').innerText()).trim()
  handoff.title = await page.locator('[data-new-title]').inputValue()
  handoff.bar = await page.locator('[data-guide-return]').count()
  results.push({ name: 'handoff-cleared', ...handoff })
  console.log('handoff after cancel:', JSON.stringify(handoff))

  // Back in the guide after a reload: the card says Started (stored on the server, not the tab).
  await page.evaluate(() => localStorage.removeItem('agenthub.onboarding'))
  await guide()
  const started = await page.locator('[data-guide-template="personal"] [data-guide-template-started]').count()
  // "Where to find my answer tomorrow" → Home, where the task is listed with its schedule.
  await scrollTo('[data-guide-answer]')
  await shot('answer-tomorrow', 'light', 1440)
  await page.click('[data-guide-answer-home]')
  await sleep(1200)
  const home = {
    startedAfterReload: started,
    path: new URL(page.url()).pathname,
    listed: await page.locator('.list .row', { hasText: 'Keep an eye on a price' }).count(),
    row: (await page.locator('.list .row').first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120),
    bar: await page.locator('[data-guide-return]').count()
  }
  await shot('home-from-answer', 'light', 1440)
  results.push({ name: 'answer-home', ...home })
  console.log('answer → home:', JSON.stringify(home))

  // Every theme and width: the screens #700 touched.
  for (const theme of THEMES) for (const width of WIDTHS) {
    await view(theme, width)
    await guide()
    await shot('goal-top', theme, width)
    await scrollTo('.templates')
    await shot('goal-templates', theme, width)
    await page.click('[data-guide-template="office"] [data-guide-template-weekday]')
    await page.click('[data-guide-template="office"] summary')
    await scrollTo('[data-guide-template="office"]')
    await shot('template-open', theme, width)
    await scrollTo('[data-guide-answer]')
    await shot('goal-answer', theme, width)
    // Every glossary word on the first screen, opened one at a time (a tap on a phone).
    for (const t of await page.locator('[data-glossary]').all()) {
      await t.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await t.locator('button').click(); await sleep(150)
      const key = await t.getAttribute('data-glossary')
      const placement = await t.evaluate(el => el.querySelector('[data-glossary-pop]')?.classList.contains('above') ? 'above' : 'below')
      await shot(`glossary-${key}-${placement}`, theme, width)
      await t.locator('button').click(); await sleep(100)
    }
    // The assistant path: its first task with the example row, and the schedule step.
    await guide()
    await page.click('[data-guide-path="assistant"]')
    for (let i = 0; i < 10; i++) {
      const heading = (await page.locator('#guide-heading').textContent()).trim()
      const term = page.locator('[data-glossary]').first()
      if (await term.count()) {
        await term.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await term.locator('button').click(); await sleep(150)
        await shot(`assistant-${i + 1}-glossary-${await term.getAttribute('data-glossary')}`, theme, width)
        await term.locator('button').click()
      }
      if (heading === 'Your first real task') { await scrollTo('[data-guide-example-result]'); await shot('assistant-example-row', theme, width) }
      if (heading === 'Make it regular') { await scrollTo('[data-guide-answer]'); await shot('schedule-answer', theme, width) }
      if ((await page.locator('[data-guide-next]').textContent()).includes('Done')) break
      await page.click('[data-guide-next]')
    }
    // New session as the template leaves it, at this width.
    await guide()
    await page.click('[data-guide-template="research"] [data-guide-template-weekday]')
    await page.click('[data-guide-template-start="research"]')
    await page.waitForSelector('[data-new-schedule-local]')
    await page.locator('[data-new-schedule-local]').scrollIntoViewIfNeeded()
    await shot('new-session-schedule', theme, width)
    await page.locator('[data-ui-mode-option]').first().scrollIntoViewIfNeeded()
    await shot('new-session-interface', theme, width)
    await page.locator('[data-submit]').scrollIntoViewIfNeeded()
    await shot('new-session-submit', theme, width)
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: '' }).catch(() => {})
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ results, errors }, null, 1))
  const screens = results.filter(r => r.file)
  console.log(`screens: ${screens.length}, targets measured: ${screens.reduce((n, r) => n + r.targets, 0)}, overflow: ${screens.filter(r => r.overflowX).length}, small: ${screens.filter(r => r.small.length).length}, covered: ${screens.filter(r => r.covered.length).length}, pop outside: ${screens.filter(r => r.pops.some(p => !p.inside)).length}`)
  console.log('errors:', JSON.stringify(errors))
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
