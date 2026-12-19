// Composer control sizes for #665 against a real backend: screenshots of the Workspace composer
// and the Terminal bar, plus each control's drawn size and its real hit area.
// Usage (see README.md): CDP=http://<browser-pod>:9222 UI_HOST=<pod-ip> SESSION=<id> SHARE=/shared/<token> \
//   OUT=<dir> SIDE=before|after PORT=5173 node composer-controls.cjs
//
// The hit area is measured by hit testing, not read from CSS: for every control the page asks
// document.elementFromPoint for each pixel of the square of the promised size (44 px on a touch
// screen, 24 px with a pointer) centred on the control. The square passes only if every pixel
// lands on that control, so a hit area that is too small and one that a neighbour's covers both
// fail.
const { chromium } = require(process.env.PLAYWRIGHT || '/opt/session-agent/node_modules/playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const host = process.env.UI_HOST
const session = process.env.SESSION
const share = process.env.SHARE
// Optional: a chat-mode session (uiMode chat) and its Viewer link; its composer is WorkspaceStream's.
const chatSession = process.env.CHAT_SESSION
const chatShare = process.env.CHAT_SHARE
const side = process.env.SIDE || 'after'
const origin = `https://${host}:${Number(process.env.PORT || 5173)}`
const out = process.env.OUT || path.join(process.cwd(), 'out')
fs.mkdirSync(out, { recursive: true })

// 1440 with a mouse, 768 as a tablet and 390 as a phone, both with touch.
const screens = [
  { width: 1440, height: 900, touch: false },
  { width: 768, height: 1024, touch: true },
  { width: 390, height: 844, touch: true }
]
const results = []

async function signIn(page, user) {
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' })
  for (let i = 0; i < 80; i++) {
    const who = await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('oidc.user:')) return JSON.parse(localStorage.getItem(k)).profile?.preferred_username
      return null
    }).catch(() => null)
    if (who === user && !new URL(page.url()).search.includes('code=')) { await page.waitForTimeout(1500); return }
    const link = page.getByRole('link', { name: `Sign in as ${user}` })
    if (await link.count()) await link.click().catch(() => {})
    else {
      const button = page.getByRole('button', { name: /^sign in$/i })
      if (await button.count()) await button.first().click().catch(() => {})
    }
    await page.waitForTimeout(250)
  }
  throw new Error('sign-in as ' + user + ' did not complete')
}

async function measure(page) {
  return page.evaluate(() => {
    const coarse = matchMedia('(pointer: coarse)').matches
    const min = coarse ? 44 : 24
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
    const name = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 28)
    function hitSquare(el) {
      const r = el.getBoundingClientRect()
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2
      let misses = 0, stolenBy = null
      // Sampled at whole pixels 1 px inside the square's edge: a control at a fractional position
      // otherwise loses a whole column to rounding although its hit area covers the square.
      for (let dx = -min / 2 + 1; dx <= min / 2 - 1; dx++) for (let dy = -min / 2 + 1; dy <= min / 2 - 1; dy++) {
        const hit = document.elementFromPoint(cx + dx, cy + dy)
        if (!hit || !(hit === el || el.contains(hit))) { misses++; if (hit && !stolenBy && hit.closest('button, select, a, textarea')) stolenBy = name(hit.closest('button, select, a, textarea')) }
      }
      return { misses, stolenBy }
    }
    function controls(root) {
      if (!root) return null
      const list = []
      for (const el of root.querySelectorAll('button, select, [data-session-account], [data-model-readonly], [data-auto-approve-badge]')) {
        if (!visible(el) || el.closest('.composer-queue, .slash-menu, [role="dialog"]')) continue
        const r = el.getBoundingClientRect()
        const interactive = el.matches('button, select')
        const hit = interactive ? hitSquare(el) : null
        // A label wider than its control runs over the border into the next one.
        const overflows = el.scrollWidth > el.clientWidth + 1
        list.push({ name: name(el), drawn: `${Math.round(r.width)}x${Math.round(r.height)}`, top: Math.round(r.top), ...(overflows ? { overflows: true } : {}),
          hitOk: interactive ? hit.misses === 0 : null, ...(hit && hit.misses ? { hitMisses: hit.misses, stolenBy: hit.stolenBy } : {}) })
      }
      const tops = list.map(c => c.top)
      return { rows: new Set(tops.map(t => Math.round(t / 8))).size, spread: tops.length ? Math.max(...tops) - Math.min(...tops) : 0, list }
    }
    const composer = document.querySelector('.workspace-composer') || document.querySelector('.composer.message-composer')
    const row = document.querySelector('.composer-controls') || document.querySelector('.message-composer .composer-row')
    const bar = document.querySelector('[data-session-bar]')
    const keys = document.querySelector('[data-terminal-keys]')
    const h = el => el && visible(el) ? Math.round(el.getBoundingClientRect().height) : null
    return {
      coarse, min, horizontalScroll: document.documentElement.scrollWidth > window.innerWidth,
      composerHeight: h(composer), cardHeight: h(document.querySelector('.composer-card')),
      textareaHeight: h(document.querySelector('.composer-input textarea, [data-chat-input]')),
      barHeight: h(bar), keysHeight: h(keys),
      composerControls: controls(row), barControls: controls(bar), keyControls: keys && visible(keys) ? controls(keys) : null
    }
  })
}

async function capture(page, cdp, screen, scheme, who) {
  await page.goto(origin + '/__identity/keys')
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() }).catch(() => {})
  await page.context().clearCookies()
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: screen.width, height: screen.height, deviceScaleFactor: 1, mobile: screen.touch })
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: screen.touch, maxTouchPoints: screen.touch ? 5 : 1 })
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] })
  if (who !== 'share') await signIn(page, who)
  const url = who === 'share' ? share : `/s/${session}`
  const views = [['workspace', url, null]]
  if (who === 'alice') views.push(['terminal', url, async () => {
    await page.locator('[data-open-terminal]').filter({ visible: true }).first().click({ timeout: 4000 })
  }])
  if (chatSession && who !== 'share') views.push(['chat', `/s/${chatSession}`, null])
  if (chatShare && who === 'share') views.push(['chat', chatShare, null])
  for (const [view, url, prepare] of views) {
    await page.goto(origin + url, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(2500)
    if (prepare) await prepare().catch(e => results.push({ view, error: String(e).slice(0, 200) }))
    await page.waitForTimeout(800)
    const name = `${side}-${screen.width}-${scheme}-${who}-${view}`
    await page.screenshot({ path: path.join(out, name + '.png') })
    // A close-up of the composer and the bar, where the change is.
    const bottom = await page.evaluate(() => {
      const el = document.querySelector('.workspace-composer, .composer.message-composer') || document.querySelector('[data-session-bar]')
      return el ? Math.max(0, Math.floor(el.getBoundingClientRect().top) - 8) : null
    })
    if (bottom !== null) await page.screenshot({ path: path.join(out, name + '-bottom.png'), clip: { x: 0, y: bottom, width: screen.width, height: screen.height - bottom } })
    results.push({ name, ...(await measure(page)) })
  }
}

;(async () => {
  const browser = await chromium.connectOverCDP(process.env.CDP)
  const ctx = browser.contexts()[0]
  const page = ctx.pages()[0] || await ctx.newPage()
  for (const extra of ctx.pages().slice(1)) await extra.close().catch(() => {})
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  for (const screen of screens) for (const scheme of ['light', 'dark']) for (const who of ['alice', 'bob', 'share']) {
    await capture(page, cdp, screen, scheme, who).catch(e => results.push({ width: screen.width, scheme, who, error: String(e).slice(0, 300) }))
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
  fs.writeFileSync(path.join(out, side + '-controls.json'), JSON.stringify(results, null, 1))
  for (const r of results) {
    if (!r.name) { console.log(JSON.stringify(r)); continue }
    const c = r.composerControls
    const all = [...(c?.list || []), ...(r.barControls?.list || []), ...(r.keyControls?.list || [])]
    const failed = all.filter(x => x.hitOk === false)
    const overflowing = all.filter(x => x.overflows).map(x => x.name)
    console.log(`${r.name} coarse=${r.coarse} hs=${r.horizontalScroll} composer=${r.composerHeight} card=${r.cardHeight} bar=${r.barHeight}` +
      (c ? ` rows=${c.rows} controls=${c.list.map(x => x.name.split(' ')[0] + ':' + x.drawn).join(',')}` : '') +
      ` overflow=${overflowing.join(',') || 'none'} hitFail=${failed.map(x => `${x.name}(${x.hitMisses}${x.stolenBy ? ' by ' + x.stolenBy : ''})`).join(',') || 'none'}`)
  }
  process.exit(0)
})()
