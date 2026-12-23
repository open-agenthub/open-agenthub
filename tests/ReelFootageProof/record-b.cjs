// Clip B — the weekday briefing in the browser's time zone (1.37): a ready-made task from the
// getting-started guide, "Every weekday", then New session with the schedule, the time zone field
// (filled from the browser) and the next run in local time; the [brackets] filled in, Start, and the
// session's "waiting for its schedule" status. Configuration and status only: no run happens on
// camera (the rig has no node to run the CronJob's pod).
//
// Run (rig up, backend-release.sh, the user has the synthetic key and a fresh guide state):
//   NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 UI=https://<pod-ip>:5173 \
//   TZ_NAME=Europe/Berlin VARIANT=phone OUT=<dir> USER_NAME=carol node record-b.cjs
const { open, signIn, recorder, sleep } = require('./reel-lib.cjs')

const UI = process.env.UI, OUT = process.env.OUT, USER_NAME = process.env.USER_NAME || 'carol'
const FILL = [['[2–3 web pages I follow, e.g. a supplier’s news page]', 'news.example.com and blog.example.com'], ['[my job]', 'my job in purchasing']]

;(async () => {
  const b = await open()
  const { page, cdp } = b
  await signIn(page, UI, USER_NAME)
  await page.waitForSelector('[data-onboarding-guide]', { timeout: 30000 })
  await sleep(1200)
  const r = recorder(b, OUT)
  await r.start()

  r.mark('Getting started: first screen', 'real')
  await r.hold(0.8)
  await r.glide('[data-guide-template="office"]', 'start')
  r.mark('Ready-made tasks', 'real')
  await r.hold(0.8)
  await r.tap('[data-guide-template="office"] summary')
  await sleep(300); await r.glide('[data-guide-template="office"] summary', 'start')
  r.mark('"A short briefing to start the day": the task text with [brackets] to fill in', 'real')
  await r.hold(1.2)
  await r.tap('[data-guide-template="office"] [data-guide-template-weekday]')
  await sleep(300); await r.glide('[data-guide-template="office"] [data-guide-template-weekday]')
  r.mark('"Run on weekdays at 8:00 your time · Europe/Berlin" — the zone is the browser\'s', 'real')
  await r.hold(1.6)

  await r.tap('[data-guide-template-start="office"]')
  await page.waitForSelector('[data-submit]')
  r.mark('Edit this task → New session, prefilled, mode Scheduled', 'real')
  await r.hold(1.0)
  await r.glide('[data-mode-option]')
  await r.hold(0.8)

  await r.tap('[data-auth-option=ApiKey]')
  await r.glide(page.getByText('stored for API billing').first())
  r.mark('Billing: the saved API key (synthetic) — scheduled runs need a stored key', 'real UI, synthetic key')
  await r.hold(1.0)

  await r.glide('[data-new-schedule-local]')
  r.mark('Schedule 0 8 * * 1-5 · Time zone field "Europe/Berlin" · "Next run: Wed, Dec 23, 08:00 (Europe/Berlin)"', 'real')
  await r.hold(2.2)

  // Filling the brackets: the text is selected, then replaced word by word.
  const ta = page.locator('[data-new-task]')
  await r.glide(ta)
  for (const [from, to] of FILL) {
    await ta.evaluate((el, from) => {
      const i = el.value.indexOf(from); el.focus(); el.setSelectionRange(i, i + from.length)
      // Bring the selection into the textarea's view: about 20 px per line.
      el.scrollTop = Math.max(0, el.value.slice(0, i).split('\n').length * 20 - 30)
    }, from)
    await r.hold(0.5)
    for (const word of to.match(/\S+\s*/g)) { await r.pause(() => cdp.send('Input.insertText', { text: word })); await sleep(140) }
    await r.hold(0.4)
  }
  r.mark('[brackets] filled in: news.example.com and blog.example.com, my job in purchasing', 'real (example hosts)')
  await r.hold(0.8)

  await r.glide('[data-submit]', 'end')
  await r.tap('[data-submit]')
  await page.waitForURL(/\/s\//, { timeout: 30000 })
  await page.getByText('Session is waiting for its schedule').waitFor({ timeout: 30000 })
  await sleep(500)
  r.mark('Start session → "Session is waiting for its schedule · Next planned run Wed, Dec 23, 08:00 (Europe/Berlin)"', 'real status; no run')
  await r.hold(2.2)

  await r.tap('[data-navigation-toggle]')
  await page.waitForSelector('[data-session-pick]')
  r.mark('Session list: "A short briefing to start the day" · Scheduled · Claude / API key · 0 8 * * 1-5 Europe/Berlin', 'real')
  await r.hold(2.0)

  await r.finish({ user: USER_NAME, sessionUrl: page.url() })
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
