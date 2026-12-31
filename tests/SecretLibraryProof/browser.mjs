import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import newTask from '../new-task.cjs'
const { chromium } = createRequire(import.meta.url)('playwright-core')
const [mode, out] = process.argv.slice(2)
const before = mode === 'before'
const local = 'http://127.0.0.1:' + (before ? 5173 : 5174)
const baseURL = 'https://example.com'
const browser = await chromium.connectOverCDP(process.env.CDP)
for (const width of [1440, 390]) {
  const height = width === 390 ? 844 : 900
  const page = browser.contexts()[0].pages()[0]
  await page.setViewportSize({ width, height })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390 })
  page.setDefaultTimeout(10000)
  // Forward through the driver to keep dev authentication bound to loopback.
  await page.route(baseURL + '/**', async route => route.fulfill({ response: await route.fetch({ url: route.request().url().replace(baseURL, local) }) }))
  await page.addInitScript(() => {
    window.writes = []
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, v) {
      window.writes.push([k, v])
      return set.call(this, k, v)
    }
  })
  const get = async path => (await page.request.get(local + '/api/' + path)).json()
  const [session] = await get('sessions')
  const secrets = await get('secrets')
  const picker = page.locator('[data-secret-grants]')
  const submit = page.locator('[data-submit]')
  for (const dialog of ['new', 'edit']) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(baseURL + (dialog === 'new' ? '/' : '/s/' + session.id))
    if (dialog === 'new') {
      await newTask.openNewTask(page, { details: true })
      await newTask.openSecrets(page)
      await page.locator('[aria-label="Project"]').selectOption(session.projectId)
    } else {
      await page.locator('.session-bar [data-session-menu-toggle]').last().click()
      await page.locator('[data-edit-session]').click()
      await newTask.openSecrets(page)
    }
    await picker.waitFor()
    await page.setViewportSize({ width, height })
    await page.locator('[data-advanced]').waitFor()
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await page.waitForSelector('html[data-theme=' + colorScheme + ']')
      await page.locator('.inline-secret').evaluate(el => el.scrollIntoView({ block: 'start' }))
      await page.waitForTimeout(300)
      const box = await submit.boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= height)
      const rows = picker.locator('[data-secret-row]:visible')
      console.log(mode, dialog, width, colorScheme, 'height', (await picker.boundingBox()).height, 'rows', await rows.count())
      assert.equal(await rows.count(), before ? 15 : 2)
      await page.screenshot({ path: out + '/698-' + [dialog, mode, width, colorScheme].join('-') + '.png' })
    }
    if (before) continue
    const toggle = picker.locator('[data-library]')
    assert.match(await toggle.innerText(), /library \(13\)/)
    await toggle.focus()
    const press = key => page.keyboard.press(key)
    await press('Enter')
    const search = picker.getByRole('searchbox')
    assert.ok(await search.evaluate(el => el === document.activeElement))
    await page.keyboard.type('key_15')
    const result = picker.locator('[data-secret-row]:visible').filter({ hasText: 'LIBRARY_KEY_15' })
    await result.waitFor()
    assert.equal(await picker.locator('[data-secret-row]:visible').count(), 3)
    const min = width === 390 ? 44 : 24
    const controls = page.locator('.inline-secret button, [data-secret-grants] :is(button,input):visible, [data-submit]')
    const sizes = await controls.evaluateAll((els, min) => els.map(el => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const { x, y, width, height } = el.getBoundingClientRect()
      for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {
        const hit = document.elementFromPoint(x + width / 2 + dx * (min / 2 - 1), y + height / 2 + dy * (min / 2 - 1))
        if (!el.contains(hit)) throw new Error('Target obscured: ' + el.tagName + ' ' + el.getAttribute('role'))
      }
      return [width, height]
    }), min)
    console.log('minimum target', Math.min(...sizes.flat()))
    assert.ok(sizes.every(([w,h]) => w >= min && h >= min))
    await search.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: out + '/698-' + dialog + '-search-' + width + '.png' })
    await search.focus()
    await press('Tab')
    assert.ok(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== 'none'))
    const focused = () => page.evaluate(() => document.activeElement.dataset.grantLevel)
    assert.equal(await focused(), 'none')
    await press('ArrowRight')
    assert.equal(await focused(), 'session')
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    await press('ArrowRight')
    assert.equal(await focused(), 'children')
    assert.equal(await result.locator('[aria-checked=true]').innerText(), 'Also child sessions')
    await press('Home')
    assert.ok(await toggle.evaluate(el => document.activeElement === el))
    await toggle.click()
    assert.equal(await search.inputValue(), '')
    await search.fill('key_15')
    await press('Tab')
    await press('ArrowRight')
    const inline = page.locator('.inline-secret')
    await inline.locator('button').click()
    const marker = randomUUID()
    await inline.getByLabel('Name').fill('UNSAVED_LIBRARY_NAME')
    await inline.locator('input[type=password]').fill(marker)
    await page.locator('[data-advanced]').click()
    const stored = await page.evaluate(() => JSON.stringify([window.writes, localStorage, sessionStorage]))
    for (const token of [marker, 'UNSAVED_LIBRARY_NAME', 'key_15', ...secrets.flatMap(s => [s.name, s.id])]) {
      assert.ok(!stored.includes(token), 'secret data in browser storage')
    }
    console.log('keyboard and storage passed')
  }
  await page.unrouteAll()
}
await browser.close()
