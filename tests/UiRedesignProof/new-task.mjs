// Creates a task and a routine on the New task page (#783) by clicking, and reads back from the API
// what the hub stored. Both sessions are deleted again.
// Run: UI=https://<host> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node new-task.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const browser = await chromium.launch()
async function open(width, theme) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  // The rig runs without a browser runtime; the page only needs to know that there is one.
  await page.route('**/api/config', async route => { const answer = await route.fetch(); await route.fulfill({ response: answer, json: { ...await answer.json(), browserEnabled: true } }) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  await form(page, phone)
  return page
}
async function form(page, phone) {
  if (phone) await page.locator('[data-phone-bar] [data-navigation-toggle]').click()
  await page.locator('.side [data-new-task]').click()
  await page.waitForSelector('.new-task textarea')
}
async function create(page, action) {
  const answer = page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions' && r.request().method() === 'POST')
  await action()
  const response = await answer
  assert.ok(response.ok(), `create answered ${response.status()}: ${(await response.text()).slice(0, 300)}`)
  const { id } = await response.json(), headers = { authorization: response.request().headers().authorization }
  const stored = await (await page.request.get(`${UI}/api/sessions/${id}`, { headers })).json()
  return { stored, remove: () => page.request.delete(`${UI}/api/sessions/${id}`, { headers }) }
}
await Promise.all([
  (async () => {
    const page = await open(1440, 'light')
    await page.screenshot({ path: `${OUT}/new-1440-light.png` })
    assert.equal(await page.locator('[data-when="routine"]').isDisabled(), true)
    await page.fill('.new-task textarea', 'Compare kettle prices at example.com. Keep it short.')
    await page.uncheck('[data-rule="spend"]')
    const task = await create(page, () => page.click('[data-submit]'))
    assert.equal(task.stored.title, 'Compare kettle prices at example.com')
    assert.equal(task.stored.mode, 'Interactive')
    assert.equal(task.stored.systemPrompt, 'Before you send or submit anything or delete anything, stop and ask the person first, and wait for the answer.')
    await task.remove()
    console.log('task stored as entered')
  })(),
  (async () => {
    const page = await open(1440, 'dark')
    await page.click('[data-kind="research"]')
    await page.click('[data-when="routine"]')
    await page.selectOption('[data-routine-repeat]', '1 * *')
    await page.fill('[data-routine-time]', '07:30')
    await page.fill('.new-task textarea', 'Write the monthly report and send it to the team.')
    await page.locator('[data-rule-conflict="send"]').waitFor()
    await page.screenshot({ path: `${OUT}/routine-hint-1440-dark.png` })
    await page.click('[data-new-more] > summary')
    await page.click('[data-auth-option="ApiKey"]')
    await page.waitForFunction(() => /Next run: \w/.test(document.querySelector('[data-next-run]')?.textContent))
    await page.screenshot({ path: `${OUT}/routine-1440-dark.png` })
    const preview = await page.locator('[data-rules-preview] p').innerText()
    const routine = await create(page, () => page.click('[data-submit]'))
    assert.equal(routine.stored.mode, 'Scheduled')
    assert.equal(routine.stored.schedule, '30 7 1 * *')
    assert.equal(routine.stored.systemPrompt, preview)
    assert.match(routine.stored.systemPrompt, /^Nobody can answer you during this run\. Do not send or submit anything, spend money or delete anything\./)
    await page.goto(`${UI}/routines`)
    await page.getByText('First of the month, 07:30').first().waitFor()
    await page.screenshot({ path: `${OUT}/routines-1440-dark.png` })
    await routine.remove()
    console.log('routine stored as said in words')
  })(),
  ...[[390, 'light'], [1024, 'light']].map(async ([width, theme]) => {
    const page = await open(width, theme)
    const problems = await page.evaluate(min => [document.scrollingElement.scrollWidth > innerWidth && 'scrolls sideways',
      document.querySelector('[data-submit]').getBoundingClientRect().bottom > innerHeight && 'start button out of view',
      ...[...document.querySelectorAll('.new-task :is(button, select, summary, textarea)')].filter(el => el.checkVisibility() && el.getBoundingClientRect().height < min).map(el => `low: ${el.textContent.trim().slice(0, 30)}`)].filter(Boolean), width === 390 ? 44 : 24)
    await page.screenshot({ path: `${OUT}/new-${width}-${theme}.png` })
    assert.deepEqual(problems, [], `${width}`)
    console.log(width, 'ok')
  })
])
await browser.close()
