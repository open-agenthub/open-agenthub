// Shared recorder for the creator clips (record-a/b/c.cjs): the capture loop, taps, eased scrolls
// and the on-screen overlays of record.cjs, so every clip is filmed the same way. See record.cjs
// and the README for why each piece is built like this.
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const sleep = ms => new Promise(r => setTimeout(r, ms))

function overlayFor(PHONE) {
  return `(() => {
    const install = () => {
      if (document.getElementById('reel-overlay-style')) return
      const st = document.createElement('style'); st.id = 'reel-overlay-style'
      st.textContent = \`
        .reel-tap{position:fixed;z-index:2147483647;pointer-events:none;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;
          background:rgba(30,90,200,.28);border:2px solid rgba(30,90,200,.75);animation:reel-tap .65s ease-out forwards}
        @keyframes reel-tap{from{transform:scale(.4);opacity:1}to{transform:scale(1.5);opacity:0}}
        #reel-pointer{position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;left:-50px;top:-50px;transition:none}
        #reel-demo{position:fixed;z-index:2147483646;pointer-events:none;left:50%;transform:translateX(-50%);bottom:var(--reel-demo-bottom,84px);top:var(--reel-demo-top,auto);
          background:rgba(20,24,32,.86);color:#fff;font:600 13px/1.3 system-ui,sans-serif;padding:7px 12px;border-radius:999px;
          max-width:92vw;white-space:nowrap;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.25)}
        #reel-demo b{color:#ffd166;letter-spacing:.04em}
        #reel-badge{position:fixed;z-index:2147483646;pointer-events:none;right:10px;bottom:var(--reel-badge-bottom,84px);background:#5b3cc4;color:#fff;font:700 12px/1 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;padding:6px 10px;border-radius:6px;box-shadow:0 2px 8px rgba(0,0,0,.2)}\`
      document.documentElement.appendChild(st)
      if (${!PHONE}) {
        const p = document.createElement('div'); p.id = 'reel-pointer'
        p.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7 19 2.6-7.6L20 11z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>'
        document.documentElement.appendChild(p)
        const last = sessionStorage.getItem('reel-pointer'); if (last) { const [x, y] = last.split(','); p.style.left = x + 'px'; p.style.top = y + 'px' }
        addEventListener('mousemove', e => { p.style.left = e.clientX + 'px'; p.style.top = e.clientY + 'px'; sessionStorage.setItem('reel-pointer', e.clientX + ',' + e.clientY) }, true)
      }
      addEventListener('pointerdown', e => { const d = document.createElement('div'); d.className = 'reel-tap'; d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; document.documentElement.appendChild(d); setTimeout(() => d.remove(), 700) }, true)
      window.__reelDemo = (text, top) => {
        sessionStorage.setItem('reel-demo-top', top === true ? '1' : String(top || ''))
        sessionStorage.setItem('reel-demo', text || '')
        let el = document.getElementById('reel-demo')
        if (!text) { el?.remove(); return }
        if (!el) { el = document.createElement('div'); el.id = 'reel-demo'; document.documentElement.appendChild(el) }
        el.innerHTML = '<b>DEMO</b> · ' + text
        // A number is the distance from the bottom in CSS px, e.g. just above a session's composer.
      el.style.setProperty('--reel-demo-top', top === true || top === '1' ? '10px' : 'auto')
      el.style.setProperty('--reel-demo-bottom', top === true || top === '1' ? 'auto' : (Number(top) ? top + 'px' : '84px'))
      }
      window.__reelBadge = text => {
        sessionStorage.setItem('reel-badge', text || '')
        let el = document.getElementById('reel-badge')
        if (!text) { el?.remove(); return }
        if (!el) { el = document.createElement('div'); el.id = 'reel-badge'; document.documentElement.appendChild(el) }
        el.textContent = text
      }
      const badge = sessionStorage.getItem('reel-badge'); if (badge) window.__reelBadge(badge)
      const demo = sessionStorage.getItem('reel-demo'); if (demo) window.__reelDemo(demo, sessionStorage.getItem('reel-demo-top'))
    }
    if (document.documentElement) install(); else addEventListener('DOMContentLoaded', install)
    addEventListener('DOMContentLoaded', install)
  })()`
}

async function open({ cdpUrl = process.env.CDP, variant = process.env.VARIANT || 'phone', theme = 'light', tz = process.env.TZ_NAME || 'Europe/Berlin' } = {}) {
  const PHONE = variant === 'phone'
  // 9:16 and 16:9 frames without letterboxing: 390x693 CSS at 2.7692 is 1080x1920; 1536x864 at
  // 1.25 is 1920x1080.
  // The label strip sits above the app, so the app gets the frame minus the strip: a label drawn
  // over the page always covered something (a tool row, "Jump to latest", the cost card).
  const STRIP = PHONE ? 26 : 24
  const VIEW = PHONE ? { width: 390, height: 693 - STRIP, deviceScaleFactor: 1080 / 390, mobile: true }
    : { width: 1536, height: 864 - STRIP, deviceScaleFactor: 1.25, mobile: false }
  const browser = await chromium.connectOverCDP(cdpUrl)
  const ctx = browser.contexts()[0]
  for (const extra of ctx.pages().slice(1)) await extra.close()
  const page = ctx.pages()[0] || await ctx.newPage()
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  await cdp.send('Emulation.setDeviceMetricsOverride', VIEW)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: PHONE, maxTouchPoints: PHONE ? 5 : 1 })
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: tz })
  await page.addInitScript(overlayFor(PHONE))
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  return { browser, ctx, page, cdp, PHONE, VIEW, STRIP, errors }
}

// Signs in off camera: the identity fixture's page is a test stand-in, not the product.
async function signIn(page, UI, user, theme = 'light') {
  await page.goto(UI + '/__identity/keys')
  await page.evaluate(t => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('agenthub.theme', t) }, theme)
  await page.goto(UI + '/')
  await page.waitForLoadState('networkidle').catch(() => {})
  const button = page.getByRole('button', { name: 'Sign in' })
  if (await button.isVisible().catch(() => false)) await button.click()
  const link = page.getByRole('link', { name: `Sign in as ${user}` })
  await link.waitFor({ timeout: 15000 })
  // Following the link's href is the same request as a click and does not depend on the fixture
  // page's hit testing under touch emulation, which refused the click after a retake.
  await page.goto(new URL(await link.getAttribute('href'), page.url()).href)
  await page.waitForLoadState('networkidle').catch(() => {})
}

function recorder({ page, cdp, PHONE, VIEW, STRIP, errors }, OUT, HOLD = Number(process.env.HOLD || 1800), stripText = process.env.STRIP_TEXT || 'Open AgentHub v1.37.1 · real app · synthetic test users') {
  // What the strip says over time: the neutral line, or "DEMO · …" while something simulated is on
  // screen, plus an optional marker on the right (clip C's "Enterprise").
  const label = { demo: '', badge: '', who: '' }, labels = []
  const relabel = () => labels.push({ ts: Date.now() / 1000, ...label })
  fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true })
  const frames = []
  // A touch or click dispatched while a screenshot is in flight is lost, so capture pauses for
  // the ~100 ms of each tap or click; one capture at a time, because with two or three in flight
  // one hung.
  let capturing = false, paused = false, inFlight = 0, seq = 0, worker, started
  const capture = async () => {
    while (capturing) {
      if (paused) { await sleep(10); continue }
      inFlight++
      const t1 = Date.now() / 1000
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: Number(process.env.QUALITY || 85), optimizeForSpeed: true }).catch(() => null)
      inFlight--
      if (!shot) { await sleep(20); continue }
      const file = `f${String(seq++).padStart(5, '0')}.jpg`
      fs.writeFileSync(path.join(OUT, 'frames', file), Buffer.from(shot.data, 'base64'))
      frames.push({ file, ts: (t1 + Date.now() / 1000) / 2 })
    }
  }
  const marks = []
  const r = {
    async start() {
      // A running screencast keeps the compositor producing frames. Without it, a dispatched touch
      // event waited for an acknowledgement that never came and the take hung on its first tap.
      cdp.on('Page.screencastFrame', f => cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}))
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 10, maxWidth: 160, maxHeight: 160 })
      capturing = true; started = Date.now() / 1000; relabel(); worker = capture()
    },
    mark(step, real) { marks.push({ t: +(Date.now() / 1000 - started).toFixed(2), step, real }); console.log(marks.at(-1).t, step) },
    hold: (k = 1) => sleep(HOLD * k),
    async pause(fn) {
      paused = true
      for (let i = 0; inFlight && i < 100; i++) await sleep(5)
      try { return await fn() } finally { paused = false }
    },
    async center(locator) {
      await locator.waitFor({ state: 'visible', timeout: 30000 })
      const off = await locator.evaluate(el => { const b = el.getBoundingClientRect(); return b.top < 70 || b.bottom > innerHeight - 150 })
      if (off) await r.glide(locator)
      await sleep(300)
      const box = await locator.boundingBox()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    },
    // A visible tap or click: on a phone a real touch sequence, on a desktop a mouse that travels
    // to the target first.
    async tap(target) {
      const locator = typeof target === 'string' ? page.locator(target).first() : target
      const { x, y } = await r.center(locator)
      if (PHONE) {
        await sleep(250)
        await r.pause(async () => {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
          await sleep(60)
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        })
      } else {
        await page.mouse.move(x, y, { steps: 28 })
        await sleep(250)
        await r.pause(async () => { await page.mouse.down(); await sleep(60); await page.mouse.up() })
      }
      await sleep(500)
    },
    // Typing shows up letter by letter; capture pauses for each insert like for a tap.
    async type(target, text, perChar = 28) {
      const locator = typeof target === 'string' ? page.locator(target).first() : target
      await r.tap(locator)
      // Word by word: a pause per letter made a two-line brief take 36 s on screen.
      for (const word of text.match(/\S+\s*|\s+/g)) {
        await r.pause(() => cdp.send('Input.insertText', { text: word }))
        await sleep(perChar * Math.min(word.length, 6))
      }
      await sleep(300)
    },
    // Slow eased scrolls: at ~10 frames per second the browser's own smooth scroll (about 0.4 s)
    // showed as three jumps; 1.2 s of rAF steps reads as a glide.
    async glide(target, block = 'center') {
      const locator = typeof target === 'string' ? page.locator(target).first() : target
      await locator.evaluate((el, [block, src]) => {
        if (!window.__reelScroll) (0, eval)(src)
        const sc = window.__reelScroller(el.parentElement)
        const box = sc === document.scrollingElement ? { top: 0, height: innerHeight } : sc.getBoundingClientRect()
        const b = el.getBoundingClientRect()
        const delta = block === 'start' ? b.top - box.top - 16 : block === 'end' ? b.bottom - (box.top + Math.min(box.height, innerHeight - box.top)) + 16 : b.top + b.height / 2 - (box.top + Math.min(box.height, innerHeight - box.top) / 2)
        return window.__reelScroll(sc, Math.max(-sc.scrollTop, Math.min(delta, sc.scrollHeight - sc.clientHeight - sc.scrollTop)))
      }, [block, SCROLL])
      await sleep(200)
    },
    demo(text) { label.demo = text || ''; relabel() },
    badge(text) { label.badge = text || ''; relabel() },
    // Who is on screen (clip C switches from the owner to the collaborator).
    who(text) { label.who = text || ''; relabel() },
    async finish(extra = {}) {
      capturing = false
      await worker
      await cdp.send('Page.stopScreencast').catch(() => {})
      frames.sort((a, b) => a.ts - b.ts)
      const W = Math.round(VIEW.width * VIEW.deviceScaleFactor), H = Math.round(VIEW.height * VIEW.deviceScaleFactor)
      const endTs = Date.now() / 1000
      // Strip images, one per distinct label, rendered by the same browser after the take.
      const files = await renderStrips({ page, cdp, PHONE, VIEW, STRIP }, OUT, labels, stripText)
      const strip = { height: Math.round(STRIP * VIEW.deviceScaleFactor), segments: labels.map((l, i) => ({ from: l.ts, to: labels[i + 1]?.ts ?? endTs, file: files[i], demo: l.demo, badge: l.badge, who: l.who })) }
      fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ variant: PHONE ? 'phone' : 'desktop', width: W, height: H, strip, startedWall: started, endTs, frames, marks, errors, ...extra }, null, 1))
      console.log(`frames: ${frames.length}, errors: ${JSON.stringify(errors)}`)
    }
  }
  return r
}

// One PNG per distinct strip state; returns the file name for each entry of labels.
async function renderStrips({ page, cdp, PHONE, VIEW, STRIP }, OUT, labels, stripText) {
  const kinds = [...new Set(labels.map(l => JSON.stringify([l.demo, l.badge, l.who])))]
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...VIEW, height: STRIP })
  const esc = t => t.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
  for (const [i, k] of kinds.entries()) {
    const [demo, badge, who] = JSON.parse(k)
    await page.setContent(`<html><body style="margin:0;height:${STRIP}px;display:flex;align-items:center;gap:8px;padding:0 10px;box-sizing:border-box;background:#14181f;color:${demo ? '#fff' : '#aab2bf'};font:${demo ? 600 : 500} ${PHONE ? 12 : 13}px/1 system-ui,sans-serif;white-space:nowrap;overflow:hidden">` +
      (who ? `<span style="background:#2b3240;color:#fff;font-weight:600;font-size:11px;padding:4px 7px;border-radius:5px">${esc(who)}</span>` : '') +
      `<span style="flex:1;overflow:hidden;text-overflow:ellipsis">${demo ? `<b style="color:#ffd166;letter-spacing:.05em">DEMO</b> · ${esc(demo)}` : esc(stripText)}</span>` +
      (badge ? `<span style="background:#6d4ce0;color:#fff;font-weight:700;letter-spacing:.06em;text-transform:uppercase;font-size:11px;padding:4px 7px;border-radius:5px">${esc(badge)}</span>` : '') + '</body></html>')
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, `strip${i}.png`), Buffer.from(shot.data, 'base64'))
  }
  return labels.map(l => `strip${kinds.indexOf(JSON.stringify([l.demo, l.badge, l.who]))}.png`)
}

const SCROLL = `window.__reelScroll = (el, delta) => new Promise(done => {
  const from = el.scrollTop, start = performance.now(), ms = 1200
  const step = now => { const k = Math.min(1, (now - start) / ms); el.scrollTop = from + delta * (k < .5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2); k < 1 ? requestAnimationFrame(step) : done() }
  requestAnimationFrame(step)
})
window.__reelScroller = el => { while (el && el !== document.body && el !== document.documentElement) { const o = getComputedStyle(el).overflowY; if (/auto|scroll/.test(o) && el.scrollHeight > el.clientHeight + 2) return el; el = el.parentElement } return document.scrollingElement }`

module.exports = { open, signIn, recorder, renderStrips, sleep }
