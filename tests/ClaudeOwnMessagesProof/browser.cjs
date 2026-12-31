'use strict'
// The recorded session in the real conversation view. See README.md.
const assert = require('node:assert/strict')
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const origin = process.env.UI || 'http://127.0.0.1:5865'
const page_ = require(require('node:path').resolve(process.argv[2]))
// The prompts of the recording are orders to the stand-in model; shown as a person would write them.
const say = { Hello: 'Hello', 'DO ["Bash",{"command":"sleep 2; echo built"': 'Build the page in the background.', 'DO ["Bash",{"command":"sleep 2; echo broken': 'Run the checks as well.' }
const entries = page_.entries.map(entry => {
  const known = entry.role === 'user' && Object.entries(say).find(([start]) => entry.text.startsWith(start))
  return known ? { ...entry, text: known[1] } : entry
})
const short = entries.filter(entry => !(entry.role === 'user' && entry.text.startsWith('DO ')) && !['tool', 'result'].includes(entry.role))
// Written, not recorded: the pinned CLI leaves no message for a stopped task.
const at = entries.at(-1).at
const more = [['finished', 'Install the packages'], ['finished', 'Lint'], ['failed', 'Unit tests (exit code 1)'], ['stopped', 'Watch the log']]
  .map(([state, name]) => ({ role: 'note', text: `Background task ${state}: ${name}`, at, notice: { kind: 'task', state, body: `Background command "${name}"\nTask: example` } }))

async function check(browser, width, theme) {
  const phone = width < 700
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(origin + '/notes-proof', route => route.fulfill({ contentType: 'text/html',
    body: '<meta name="viewport" content="width=device-width"><style>#app{position:fixed!important;inset:0!important;display:flex;height:100%;min-height:0!important}</style><main id="app"></main>' }))
  await page.goto(origin + '/notes-proof')
  await page.evaluate(async ({ theme, native }) => {
    document.documentElement.dataset.theme = theme
    await import('/src/theme.css')
    await import('/src/style.css')
    const { default: Timeline } = await import('/src/components/workspace/ConversationTimeline.vue')
    const { toTranscriptItems } = await import('/src/lib/transcript.js')
    const { createApp, h } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
    createApp({ render: () => h(Timeline, { items: toTranscriptItems(native), source: 'native', sessionId: 'demo' }) }).mount('#app')
    await document.fonts.ready
  }, { theme, native: { source: 'native', entries: [...short, ...more, { role: 'assistant', text: 'One of them failed: the unit tests.', at }] } })
  const shot = name => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}-${width}-${theme}-${name}.png` })
  await page.locator('[data-workspace-conversation]').waitFor()
  const scroller = page.locator('.conversation-scroll')
  await scroller.evaluate(el => { el.scrollTop = 0 })
  await shot('top')
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight })
  await shot('end')
  if (process.env.BASELINE) return page.close()

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
  assert.equal(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth), true, 'the conversation scrolls sideways')
  const users = await page.locator('[data-workspace-role="user"]').allInnerTexts()
  assert.equal(users.filter(text => /task-notification/.test(text)).length, 1, 'only the pasted block is the person\'s')
  const summaries = page.locator('[data-conversation-note] > summary, [data-task-group] > summary')
  for (const box of await summaries.evaluateAll(all => all.filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect().height))) assert.ok(box >= (phone ? 44 : 24), `height ${box}`)

  const group = page.locator('[data-task-group]').last()
  assert.match(await group.locator(':scope > summary').innerText(), /4 background tasks: 2 finished, 1 failed, 1 stopped/)
  await group.locator(':scope > summary').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  assert.equal(await group.locator('[data-notice="task"]').first().evaluate(el => el.open), true)
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight })
  await shot('open')
  const summary = page.locator('[data-notice="compaction"]')
  await summary.locator('summary').click()
  await summary.scrollIntoViewIfNeeded()
  await shot('summary')
  assert.equal(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  assert.deepEqual(errors, [])
  console.log(width, theme, 'ok', await summaries.count(), 'folded notes')
  await page.close()
}

;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try { for (const width of [390, 1440]) for (const theme of ['light', 'dark']) await check(browser, width, theme) }
  finally { await browser.close() }
})().catch(error => { console.error(error); process.exitCode = 1 })
