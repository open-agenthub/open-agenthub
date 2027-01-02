import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import newTask from '../new-task.cjs'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const [executablePath, out, mode] = process.argv.slice(2)
const before = mode === 'before'
const browser = await chromium.launch({ executablePath, args: ['--disable-gpu'] })
const page = await browser.newPage({ baseURL: 'http://127.0.0.1:5174' })
page.setDefaultTimeout(10000)
const toggle = page.locator('[data-advanced]')
// What the section folds: secrets, repositories and Git access on both pages (#857).
const folded = page.locator('[data-new-secrets], [data-edit-secrets]')
if (mode === 'connected') {
  await page.goto('/')
  await newTask.openNewTask(page)
  // A connected provider opens the section until the person chooses.
  await page.locator('.result').first().waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await page.locator('.result').first().click()
  await toggle.click()
  await page.reload()
  await newTask.openNewTask(page)
  await page.locator('.result').first().waitFor({ state: 'attached' })
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  console.log('PASS a connected provider opens the section, closing it survives reload')
  await browser.close()
  process.exit(0)
}
const session = (await (await page.request.get('/api/sessions')).json()).find(s => s.mode === 'Interactive' && !s.sharedBy)
const submit = page.locator('[data-submit]')
for (const dialog of ['new', 'edit']) {
  await page.setViewportSize({ width: 1440, height: 900 })
  if (dialog === 'new') {
    await page.goto('/')
    await newTask.openNewTask(page, { details: true })
  } else {
    await page.goto('/s/' + session.id)
    await page.locator('.session-bar [data-session-menu-toggle]').last().click()
    await page.locator('[data-edit-session]').click()
  }
  await toggle.waitFor()
  await page.locator('.inline-secret').waitFor({ state: 'attached' })
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await folded.isVisible(), before)
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      await page.waitForSelector('html[data-theme=' + colorScheme + ']')
      await toggle.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await page.waitForTimeout(300)
      if (!before) {
        const rect = await toggle.boundingBox()
        const action = await submit.boundingBox()
        assert.ok(rect.height >= (width === 390 ? 44 : 24))
        assert.ok(action.y >= 0 && action.y + action.height <= page.viewportSize().height)
        console.log(dialog, colorScheme, width, 'toggle height', rect.height)
      }
      await page.screenshot({ path: out + '/' + dialog + '-' + mode + '-' + width + '-' + colorScheme + '.png' })
    }
  }
  if (before) continue
  await toggle.focus()
  await page.keyboard.press('Enter')
  assert.ok(await folded.isVisible())
  await toggle.evaluate(el => el.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(300)
  await page.screenshot({ path: out + '/' + dialog + '-expanded.png' })
  await page.locator('.manual .branch').fill('feature')
  await page.locator('[data-mcp-as-text]').click()
  const config = page.locator('[data-mcp-config]')
  await config.fill('{')
  await toggle.click()
  await submit.click()
  await page.waitForFunction(() => document.activeElement.matches('[data-mcp-config]'))
  assert.equal(await page.locator('.manual .branch').inputValue(), 'feature')
  await config.fill('')
  if (dialog === 'new') {
    await page.locator('[data-resource=cpuLimit]').fill('invalid')
    await page.locator('[data-new-more] > summary').click()
    const result = page.waitForResponse(r => r.url().endsWith('/api/sessions') && r.request().method() === 'POST')
    await submit.click()
    assert.equal((await result).status(), 400)
    await page.waitForFunction(() => document.activeElement.matches('[data-resource=cpuLimit]'))
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.reload()
    await newTask.openNewTask(page, { details: true })
    await toggle.waitFor()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  }
  console.log('PASS', dialog, 'default, keyboard, preserved branch, validation and focus')
}
if (!before) {
  await page.setViewportSize({ width: 1440, height: 900 })
  // MCP has a section of its own, so the check above left this one closed.
  await toggle.click()
  await page.goto('/')
  await newTask.openNewTask(page, { details: true })
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  console.log('PASS edit preference carried to new session')
}
await browser.close()
