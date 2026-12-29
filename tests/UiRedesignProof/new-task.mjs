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
async function open(width, theme, answers = {}) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  // The rig runs without a browser runtime; the page only needs to know that there is one.
  await page.route('**/api/config', async route => { const answer = await route.fetch(); await route.fulfill({ response: answer, json: { ...await answer.json(), browserEnabled: true, ...'/api/git/providers' in answers && { gitEnabled: true } } }) })
  for (const [path, json] of Object.entries(answers)) await page.route(url => url.pathname === path, route => route.fulfill({ json }))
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
// Every control in view, both ways. A checkbox is pressed through its label, so that is what counts.
// Links and buttons inside a sentence are as wide as their words.
const small = (page, min) => page.evaluate(min => [...document.querySelectorAll('.new-task :is(button, select, summary, textarea, input, a[href])')]
  .filter(el => el.checkVisibility()).map(el => [el, (el.matches('[type=checkbox], [type=radio]') && el.closest('label') || el).getBoundingClientRect()])
  .filter(([, box]) => box.height < min - 0.5 || box.width < min - 0.5)
  .map(([el, box]) => `${Math.round(box.width)}x${Math.round(box.height)} ${(el.getAttribute('aria-label') || el.closest('label')?.textContent || el.textContent || el.placeholder || el.className).trim().slice(0, 40)}`), min)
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
    await page.screenshot({ path: `${OUT}/new-1440-light.png`, fullPage: true })
    await page.fill('.new-task textarea', 'Compare kettle prices at example.com. Keep it short.')
    await page.uncheck('[data-rule="spend"]')
    // To Connections and back: a second tab, still signed in, and the draft is where it was.
    const [tab] = await Promise.all([page.context().waitForEvent('page'), page.click('[data-open-connections]')])
    await tab.waitForSelector('[data-connections]')
    assert.equal(new URL(tab.url()).pathname, '/settings/connections')
    const again = page.waitForResponse(r => new URL(r.url()).pathname === '/api/credentials')
    await tab.close()
    // Headless Chromium keeps every tab "visible", so the event of coming back is sent by hand.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await again
    assert.match(await page.inputValue('.new-task textarea'), /^Compare kettle/)
    await page.fill('[data-new-title]', 'Kettle prices')
    await page.fill('[data-new-repositories] .manual input', 'https://git.example.com/shop/prices.git')
    await page.fill('[data-new-repositories] .branch', 'main')
    await page.click('[data-new-repositories] .manual button')
    const task = await create(page, () => page.click('[data-submit]'))
    assert.equal(task.stored.title, 'Kettle prices')
    assert.deepEqual(task.stored.repos.map(r => [r.url, r.branch]), [['https://git.example.com/shop/prices.git', 'main']])
    assert.equal(task.stored.mode, 'Interactive')
    assert.equal(task.stored.systemPrompt, 'Before you send or submit anything, push to a repository or delete anything, stop and ask the person first, and wait for the answer.')
    await task.remove()
    console.log('task stored as entered')
  })(),
  ...[[1440, 'dark'], [390, 'light']].map(async ([width, theme]) => {
    const page = await open(width, theme)
    await page.click('[data-when="routine"]')
    await page.selectOption('[data-routine-repeat]', '1 * *')
    await page.fill('[data-routine-time]', '07:30')
    await page.fill('.new-task textarea', 'Write the monthly report and send it to the team.')
    await page.locator('[data-rule-conflict="send"]').waitFor()
    await page.screenshot({ path: `${OUT}/routine-hint-${width}-${theme}.png` })
    await page.locator('[data-routine-browser]').waitFor()
    await page.click('[data-auth-option="ApiKey"]')
    await page.waitForFunction(() => /Next run: \w/.test(document.querySelector('[data-next-run]')?.textContent))
    await page.screenshot({ path: `${OUT}/routine-${width}-${theme}.png` })
    assert.deepEqual(await small(page, width === 390 ? 44 : 24), [], `routine ${width}`)
    const preview = await page.locator('[data-rules-preview] p').innerText()
    const routine = await create(page, () => page.click('[data-submit]'))
    assert.equal(routine.stored.mode, 'Scheduled')
    assert.equal(routine.stored.schedule, '30 7 1 * *')
    assert.equal(routine.stored.systemPrompt, preview)
    assert.match(routine.stored.systemPrompt, /^Nobody can answer you during this run\. Do not send or submit anything, push to a repository, spend money or delete anything\./)
    await page.goto(`${UI}/routines`)
    await page.getByText('First of the month, 07:30').first().waitFor()
    await page.screenshot({ path: `${OUT}/routines-${width}-${theme}.png` })
    await routine.remove()
    console.log(width, 'routine stored as said in words')
  }),
  // Connected accounts and several tokens, which the rig has not: answered here, read only.
  ...[[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']].map(async ([width, theme]) => {
    const page = await open(width, theme, {
      '/api/session-defaults': { autoApprove: true },
      '/api/git/providers': [{ id: 'gl', type: 'gitlab', displayName: 'GitLab', connected: true, username: 'alice' }],
      '/api/git/projects': ['shop/prices', 'shop/checkout', 'office/reports'].map(name => ({ fullName: name, url: `https://git.example.com/${name}.git`, defaultBranch: 'main', providerId: 'gl' })),
      '/api/credentials': { claudeSubscription: true, gitPats: [['a', 'git.example.com', 'work', true], ['b', 'git.example.com', 'private', false], ['c', 'code.example.com', '', true]].map(([id, host, label, isDefault]) => ({ id, kind: 'gitlab', host, label, isDefault })) }
    })
    await page.locator('[data-example]', { hasText: 'Fix a failing test' }).click()
    await page.click('[data-example-repository] button')
    await page.locator('[data-new-repositories] .result input').first().check()
    await page.locator('[data-example-repository]').waitFor({ state: 'detached' })
    assert.match(await page.innerText('[data-git-access]'), /git\.example\.com, code\.example\.com/)
    await page.locator('[data-new-development]').evaluate(e => e.scrollIntoView())
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth - innerWidth), 0)
    const min = width === 390 ? 44 : 24
    assert.deepEqual(await small(page, min), [], `connected ${width}`)
    await page.screenshot({ path: `${OUT}/development-${width}-${theme}.png` })
    // Another account at the same provider, connected in the second tab.
    await page.route(url => url.pathname === '/api/git/projects', route => route.fulfill({ json: [{ fullName: 'other/account', url: 'https://git.example.com/other/account.git', defaultBranch: 'main', providerId: 'gl' }] }))
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.locator('.result', { hasText: 'other/account' }).waitFor()
    assert.equal(await page.locator('.result').count(), 1)
    await page.getByRole('button', { name: 'Remove shop/prices' }).waitFor()
    // Root is ticked far from the closed More options, where Auto approve is on by default.
    if (await page.locator('[data-advanced]').getAttribute('aria-expanded') !== 'true') await page.click('[data-advanced]')
    await page.check('[data-root]')
    assert.equal(await page.locator('[data-new-more]').evaluate(e => e.open), false)
    const seen = await page.locator('[data-root-warning]').evaluate(e => { const b = e.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight })
    assert.ok(seen, `${width}: the root warning is in view`)
    await page.screenshot({ path: `${OUT}/root-${width}-${theme}.png` })
    assert.deepEqual(await small(page, min), [], `developer settings ${width}`)
    await page.click('[data-root-warning] button')
    assert.ok(await page.locator('[data-new-auto-approve]').evaluate(e => e === document.activeElement))
    await page.locator('[data-new-more]').evaluate(e => e.scrollIntoView())
    await page.screenshot({ path: `${OUT}/more-${width}-${theme}.png` })
    assert.deepEqual(await small(page, min), [], `more options ${width}`)
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth - innerWidth), 0)
    await page.locator('[data-new-auto-approve]').uncheck()
    await page.locator('[data-root-warning]').waitFor({ state: 'detached' })
    console.log(width, 'an example leads to its repository')
  }),
  ...[[390, 'light'], [390, 'dark'], [1024, 'light'], [1440, 'dark']].map(async ([width, theme]) => {
    const page = await open(width, theme)
    const problems = await page.evaluate(() => [document.scrollingElement.scrollWidth > innerWidth && 'scrolls sideways',
      document.scrollingElement.scrollHeight > innerHeight && 'the app scrolls as a whole',
      document.querySelector('[data-submit]').getBoundingClientRect().bottom > innerHeight && 'start button out of view',
].filter(Boolean))
    problems.push(...await small(page, width === 390 ? 44 : 24))
    // Agent and When start on the first screen of a desktop, side by side.
    if (width === 1440 && !await page.evaluate(() => { const [a, w] = ['.columns .left', '.columns .right'].map(q => document.querySelector(q).getBoundingClientRect()); return a.top === w.top && a.top < innerHeight - 160 })) problems.push('agent and When are not on the first screen')
    // The page scrolls inside the shell, so it is shown part by part.
    const steps = await page.evaluate(() => { let e = document.querySelector('.new-task'); while (e.scrollHeight <= e.clientHeight + 1 || getComputedStyle(e).overflowY === 'visible') e = e.parentElement; e.dataset.scroller = ''; return Math.ceil(e.scrollHeight / (e.clientHeight - 80)) })
    for (let i = 0; i < steps; i++) {
      await page.evaluate(i => { const e = document.querySelector('[data-scroller]'); e.scrollTop = i * (e.clientHeight - 80) }, i)
      await page.screenshot({ path: `${OUT}/new-${width}-${theme}-${i}.png` })
    }
    assert.deepEqual(problems, [], `${width}`)
    console.log(width, 'ok')
  })
])
await browser.close()
