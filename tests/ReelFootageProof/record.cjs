// Records the getting-started guide as continuous video in the session browser, against the real
// backend rig of tests/OnboardingProof (OIDC, Postgres, kube-apiserver), for the walkthrough reel.
// Frames are full-resolution CDP screenshots, each with its timestamp; encode.mjs turns them into
// constant-rate video.
//
// Run (after reset.sh, so the user is new and the guide opens by itself):
//   NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://<pod-ip>:5173 \
//   KUBE_URL=https://127.0.0.1:16443 KUBE_TOKEN=admintoken NODE_EXTRA_CA_CERTS=<k8s rig>/ca.crt \
//   VARIANT=phone|desktop [SHORT=1] OUT=<dir> USER_NAME=carol node record.cjs
//
// What is not real is marked on screen while it is visible: the demo session has no running agent
// (the rig has no kubelet, so it stays "Session starting"), and its question is posted with the
// session's callback token the way the in-pod MCP server would post it.
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const UI = process.env.UI, OUT = process.env.OUT, USER_NAME = process.env.USER_NAME || 'carol'
const VARIANT = process.env.VARIANT || 'phone', SHORT = process.env.SHORT === '1'
const PHONE = VARIANT === 'phone'
// 9:16 and 16:9 frames without letterboxing: 390x693 CSS at 2.7692 is 1080x1920; 1536x864 at
// 1.25 is 1920x1080.
const VIEW = PHONE ? { width: 390, height: 693, deviceScaleFactor: 1080 / 390, mobile: true }
  : { width: 1536, height: 864, deviceScaleFactor: 1.25, mobile: false }
const HOLD = Number(process.env.HOLD || 1700)
const sleep = ms => new Promise(r => setTimeout(r, ms))
fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true })

// Tap ripple (phone), a drawn pointer (desktop: the real cursor is not part of a screenshot) and
// the "Demo" label, re-installed on every navigation.
const overlay = `(() => {
  const install = () => {
    if (document.getElementById('reel-overlay-style')) return
    const st = document.createElement('style'); st.id = 'reel-overlay-style'
    st.textContent = \`
      .reel-tap{position:fixed;z-index:2147483647;pointer-events:none;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;
        background:rgba(30,90,200,.28);border:2px solid rgba(30,90,200,.75);animation:reel-tap .65s ease-out forwards}
      @keyframes reel-tap{from{transform:scale(.4);opacity:1}to{transform:scale(1.5);opacity:0}}
      #reel-pointer{position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;left:-50px;top:-50px;transition:none}
      #reel-demo{position:fixed;z-index:2147483646;pointer-events:none;left:50%;transform:translateX(-50%);bottom:84px;
        background:rgba(20,24,32,.86);color:#fff;font:600 13px/1.3 system-ui,sans-serif;padding:7px 12px;border-radius:999px;
        max-width:92vw;text-align:center;box-shadow:0 2px 10px rgba(0,0,0,.25)}
      #reel-demo b{color:#ffd166;letter-spacing:.04em}\`
    document.documentElement.appendChild(st)
    if (${!PHONE}) {
      const p = document.createElement('div'); p.id = 'reel-pointer'
      p.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7 19 2.6-7.6L20 11z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>'
      document.documentElement.appendChild(p)
      const last = sessionStorage.getItem('reel-pointer'); if (last) { const [x, y] = last.split(','); p.style.left = x + 'px'; p.style.top = y + 'px' }
      addEventListener('mousemove', e => { p.style.left = e.clientX + 'px'; p.style.top = e.clientY + 'px'; sessionStorage.setItem('reel-pointer', e.clientX + ',' + e.clientY) }, true)
    }
    addEventListener('pointerdown', e => { const d = document.createElement('div'); d.className = 'reel-tap'; d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; document.documentElement.appendChild(d); setTimeout(() => d.remove(), 700) }, true)
    window.__reelDemo = text => {
      sessionStorage.setItem('reel-demo', text || '')
      let el = document.getElementById('reel-demo')
      if (!text) { el?.remove(); return }
      if (!el) { el = document.createElement('div'); el.id = 'reel-demo'; document.documentElement.appendChild(el) }
      el.innerHTML = '<b>DEMO</b> · ' + text
    }
    const demo = sessionStorage.getItem('reel-demo'); if (demo) window.__reelDemo(demo)
  }
  if (document.documentElement) install(); else addEventListener('DOMContentLoaded', install)
  addEventListener('DOMContentLoaded', install)
})()`

;(async () => {
  const browser = await chromium.connectOverCDP(process.env.CDP)
  const ctx = browser.contexts()[0]
  for (const extra of ctx.pages().slice(1)) await extra.close()
  const page = ctx.pages()[0] || await ctx.newPage()
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  await cdp.send('Emulation.setDeviceMetricsOverride', VIEW)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: PHONE, maxTouchPoints: PHONE ? 5 : 1 })
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: process.env.TZ_NAME || 'Europe/Berlin' })
  await page.addInitScript(overlay)
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))

  // Sign in off camera: the identity fixture's page is a test stand-in, not the product.
  await page.goto(UI + '/__identity/keys')
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('agenthub.theme', 'light') })
  await page.goto(UI + '/')
  await page.waitForLoadState('networkidle').catch(() => {})
  const signIn = page.getByRole('button', { name: 'Sign in' })
  if (await signIn.isVisible().catch(() => false)) await signIn.click()
  const userLink = page.getByRole('link', { name: `Sign in as ${USER_NAME}` })
  await userLink.waitFor({ timeout: 15000 })

  // Recording starts with the click that returns to the app, so the first visit is on camera.
  // Page.startScreencast sends frames at CSS size in this browser (390x693 for the phone), so
  // frames are full-resolution screenshots instead, one at a time (about 20 per second measured),
  // each stamped with the middle of its capture.
  const frames = []
  // A touch or click dispatched while a screenshot is in flight is lost (the page stayed on the
  // goal chooser), so capture pauses for the ~100 ms of each tap or click.
  let capturing = true, paused = false, inFlight = 0, seq = 0
  const [W, H] = [Math.round(VIEW.width * VIEW.deviceScaleFactor), Math.round(VIEW.height * VIEW.deviceScaleFactor)]
  const worker = async () => {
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
  // A running screencast keeps the compositor producing frames. Without it, a dispatched touch
  // event waited for an acknowledgement that never came and the take hung on its first tap.
  cdp.on('Page.screencastFrame', f => cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}))
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 10, maxWidth: 160, maxHeight: 160 })
  const workers = [...Array(Number(process.env.WORKERS || 1))].map((_, i) => sleep(i * 25).then(worker))
  const t0 = Date.now() / 1000
  const started = Date.now() / 1000
  const marks = []
  const mark = (step, real) => { marks.push({ t: +(Date.now() / 1000 - started).toFixed(2), step, real }); console.log(marks.at(-1).t, step) }
  const hold = (k = 1) => sleep(HOLD * k)

  let pointer = { x: VIEW.width / 2, y: VIEW.height / 2 }
  async function center(locator) {
    await locator.waitFor({ state: 'visible', timeout: 30000 })
    const off = await locator.evaluate(el => { const r = el.getBoundingClientRect(); return r.top < 70 || r.bottom > innerHeight - 140 })
    if (off) await glide(locator)
    await sleep(300)
    const box = await locator.boundingBox()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  // A visible tap or click on an element; on a phone a real touch sequence, on a desktop a mouse
  // that travels to the target first.
  async function tap(target) {
    const locator = typeof target === 'string' ? page.locator(target).first() : target
    const { x, y } = await center(locator)
    if (PHONE) {
      await sleep(250)
      paused = true
      for (let i = 0; inFlight && i < 100; i++) await sleep(5)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await sleep(60)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      paused = false
    } else {
      await page.mouse.move(x, y, { steps: 28 })
      pointer = { x, y }
      await sleep(250)
      paused = true
      for (let i = 0; inFlight && i < 100; i++) await sleep(5)
      await page.mouse.down(); await sleep(60); await page.mouse.up()
      paused = false
    }
    await sleep(500)
  }
  // Slow eased scrolls: at the ~10 frames per second the capture manages, the browser's own smooth
  // scroll (about 0.4 s) showed as three jumps; 1.2 s of rAF steps reads as a glide.
  const SCROLL = `window.__reelScroll = (el, delta) => new Promise(done => {
    const from = el.scrollTop, start = performance.now(), ms = 1200
    const step = now => { const k = Math.min(1, (now - start) / ms); el.scrollTop = from + delta * (k < .5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2); k < 1 ? requestAnimationFrame(step) : done() }
    requestAnimationFrame(step)
  })
  window.__reelScroller = el => { while (el && el !== document.body && el !== document.documentElement) { const o = getComputedStyle(el).overflowY; if (/auto|scroll/.test(o) && el.scrollHeight > el.clientHeight + 2) return el; el = el.parentElement } return document.scrollingElement }`
  async function glide(target, block = 'center') {
    const locator = typeof target === 'string' ? page.locator(target).first() : target
    await locator.evaluate((el, [block, src]) => {
      if (!window.__reelScroll) (0, eval)(src)
      const sc = window.__reelScroller(el.parentElement)
      const box = sc === document.scrollingElement ? { top: 0, height: innerHeight } : sc.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      const delta = block === 'start' ? r.top - box.top - 16 : r.top + r.height / 2 - (box.top + Math.min(box.height, innerHeight - box.top) / 2)
      return window.__reelScroll(sc, Math.max(-sc.scrollTop, Math.min(delta, sc.scrollHeight - sc.clientHeight - sc.scrollTop)))
    }, [block, SCROLL])
    await sleep(200)
  }
  async function scrollBy(px) {
    await page.evaluate(([px, src]) => {
      if (!window.__reelScroll) (0, eval)(src)
      const g = document.querySelector('[data-onboarding-guide]')
      const sc = [...(g || document.body).querySelectorAll('*')].find(e => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 2) || window.__reelScroller(g || document.body)
      return window.__reelScroll(sc, Math.max(-sc.scrollTop, Math.min(px, sc.scrollHeight - sc.clientHeight - sc.scrollTop)))
    }, [px, SCROLL])
    await sleep(200)
  }
  const demo = text => page.evaluate(t => window.__reelDemo?.(t), text)
  const heading = async () => (await page.locator('#guide-heading').textContent()).trim()
  const next = () => tap('[data-guide-next]')

  // 1. First visit: the guide opens by itself.
  // Following the link's href is the same request as a click and does not depend on the
  // fixture page's hit testing under touch emulation, which refused the click after a retake.
  await page.goto(new URL(await userLink.getAttribute('href'), page.url()).href)
  await page.waitForSelector('[data-onboarding-guide]', { timeout: 30000 })
  await sleep(600)
  mark('First visit after sign-in: the guide opens by itself (goal chooser)', 'real')
  await hold(1.3)
  await scrollBy(PHONE ? 260 : 200); await hold(0.6)
  await scrollBy(PHONE ? -400 : -300); await sleep(400)

  // 2. Goal.
  await tap('[data-guide-path="assistant"]')
  mark(`Goal chosen: "Set up a personal work assistant" → step "${await heading()}"`, 'real')
  await hold()
  if (!SHORT) { await scrollBy(PHONE ? 320 : 220); await hold(0.8); await scrollBy(-600) }
  await next()

  // 3. Demo confirmation and start.
  mark(`Step "${await heading()}"`, 'real')
  await hold(0.8)
  await tap('[data-guide-demo]')
  await page.waitForSelector('[data-guide-demo-confirm]')
  await glide('[data-guide-demo-confirm]')
  mark('Demo confirmation: cost note, account choice, auto-approve', 'real')
  await hold(1.4)
  await glide('[data-guide-demo-start]')
  await tap('[data-guide-demo-start]')
  await page.waitForSelector('[data-guide-return]', { timeout: 30000 })
  const sessionId = decodeURIComponent(new URL(page.url()).pathname.split('/')[2] || '')
  await demo('no agent runs in this recording')
  mark('Demo session created for real (pod Pending: the rig has no kubelet) → "Session starting"', 'real session, no running agent')
  await hold(1.2)

  // 4. The demo's question (simulated agent question).
  const pod = await (await fetch(`${process.env.KUBE_URL}/api/v1/namespaces/agenthub-sessions/pods/session-${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${process.env.KUBE_TOKEN}` } })).json()
  const token = pod.spec.containers.flatMap(c => c.env || []).find(e => e.name === 'AGENTHUB_CALLBACK_TOKEN')?.value
  const res = await fetch(`${process.env.BACKEND || 'http://127.0.0.1:8080'}/internal/sessions/${encodeURIComponent(sessionId)}/decisions`, {
    method: 'POST', headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Which of these do you want first?', options: ['A short research summary', 'A draft e-mail', 'A weekly to-do list'], allowText: true })
  })
  if (!res.ok) throw new Error('decision post ' + res.status)
  await demo('agent question simulated for this recording')
  await page.waitForFunction(() => document.querySelector('[data-guide-return]')?.innerText.includes('Needs you'), null, { timeout: 30000 })
  mark('Guide bar: the demo asks under Needs you (simulated agent question)', 'simulated')
  await hold()
  await tap('[data-guide-return-home]')
  const option = page.getByRole('button', { name: /A short research summary/ }).first()
  await option.waitFor({ timeout: 15000 })
  mark('Home → Needs you with the demo question (simulated agent question)', 'simulated question, real inbox')
  await hold(1.3)
  await tap(option)
  await page.waitForSelector('[data-guide-return-continue]', { timeout: 30000 })
  await demo('')
  mark(`Answered in the real inbox → "${(await page.locator('[data-guide-return-status]').innerText()).trim()}"`, 'real')
  await hold(1.4)
  await tap('[data-guide-return-continue]')
  await page.waitForSelector('[data-onboarding-guide]')
  mark(`Continue the guide → "${await heading()}"`, 'real')
  await hold(SHORT ? 0.8 : 1)

  if (!SHORT) {
    // 5. Ready-made task: back to the first screen.
    while (await page.locator('[data-guide-path]').count() === 0) { await tap('[data-guide-back]'); await sleep(250) }
    mark('Back to the first screen', 'real')
    await glide('[data-guide-template="office"]', 'start')
    mark('Ready-made tasks', 'real')
    await hold(0.8)
    await tap('[data-guide-template="office"] summary')
    await sleep(400); await glide('[data-guide-template="office"] summary', 'start')
    mark('Ready-made task opened: "A short briefing to start the day"', 'real')
    await hold(1.2)
    await tap('[data-guide-template="office"] [data-guide-template-weekday]')
    await sleep(300); await glide('[data-guide-template="office"] [data-guide-template-schedule-note]')
    mark('"Every weekday" on: local time and UTC note', 'real')
    await hold(1.5)
    await tap('[data-guide-template-start="office"]')
    await page.waitForSelector('[data-submit]')
    mark('Edit this task → New session prefilled (Scheduled, weekday cron, local-time hint); not started', 'real')
    await hold(1.2)
    await glide('[data-new-task]').catch(() => {})
    await hold(0.8)
    await glide('[data-new-schedule-local]').catch(() => {})
    await hold(1.2)
    await tap(page.getByRole('button', { name: 'Cancel', exact: true }))
    await page.waitForSelector('[data-onboarding-guide]')

    // 6. Where the result lives.
    await glide('[data-guide-answer]')
    mark('"Where to find my answer tomorrow"', 'real')
    await hold(1.3)
    await tap('[data-guide-answer-home]')
    await sleep(800)
    await hold(0.6)
    await glide(page.locator('.list-head', { hasText: 'What your agents are up to' }), 'start')
    mark('Home: the demo session listed under "What your agents are up to"', 'real session, no running agent')
    await hold(1.5)

    // 7. Supplement: team screen and Done.
    await page.goto(UI + '/getting-started')
    await page.waitForSelector('[data-onboarding-guide]')
    if (await page.locator('[data-guide-path="assistant"]').count()) await tap('[data-guide-path="assistant"]')
    for (let i = 0; i < 8 && !(await page.locator('[data-guide-next]').textContent()).includes('Done'); i++) {
      if ((await heading()) === 'Make it regular') { mark('Step "Make it regular" (schedule)', 'real'); await hold(0.8) }
      await next()
    }
    mark(`Step "${await heading()}" with the org chart`, 'real')
    await hold(0.8)
    const large = page.locator('[data-guide-large-team]')
    if (await large.isVisible().catch(() => false)) { await tap(large); await glide('[data-team-chart]'); await hold(0.8) }
    await tap('[data-guide-next]')
    await sleep(800)
    mark('Done → the guide closes, Home', 'real')
    await hold(0.8)
    await glide(page.locator('.list-head', { hasText: 'What your agents are up to' }), 'start').catch(() => {})
    await hold(1.2)
  }

  capturing = false
  await Promise.all(workers)
  await cdp.send('Page.stopScreencast')
  frames.sort((a, b) => a.ts - b.ts)
  const end = Date.now() / 1000
  fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ variant: VARIANT, width: W, height: H, startedWall: started, firstFrameTs: t0, endTs: end, frames, marks, errors, sessionId }, null, 1))
  console.log(`frames: ${frames.length}, errors: ${JSON.stringify(errors)}`)
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
