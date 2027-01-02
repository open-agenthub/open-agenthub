import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
const api = await browser.newContext({ baseURL: 'http://127.0.0.1:8080/api/' })
const project = await api.request.post('projects', { data: { name: 'Reports' } })
assert.ok(project.ok(), String(project.status()))
const { id } = await project.json()
const created = []
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    await page.goto('http://127.0.0.1:5173/')
    await page.waitForSelector('.shell')
    if (phone) await page.locator('[data-phone-bar] [data-navigation-toggle]').click()
    else await page.locator(`[data-project-drop="${id}"]`).hover()
    await page.locator(`[data-project-menu="${id}"] .menu-btn`).click()
    await page.click(`[data-project-secrets-open="${id}"]`)
    const dialog = page.locator('[data-project-secrets]')
    await dialog.locator('[data-project-secrets-save]:enabled').waitFor()
    if (before) await shot('before')
    else {
      const add = dialog.getByRole('button', { name: 'Add secret', exact: true })
      const key = 'REPORT_' + width + '_' + theme.toUpperCase()
      const form = dialog.getByRole('form')
      const save = form.getByRole('button', { name: 'Save and add' })
      await add.press('Enter')
      assert.ok(await form.getByLabel('Name').evaluate(e => e === document.activeElement))
      await page.keyboard.type(key)
      await page.keyboard.press('Tab')
      const file = theme === 'dark'
      if (file) {
        await page.keyboard.press('ArrowDown')
        await form.locator('input[type=file]').setInputFiles({ name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('sample\nsecond line\n') })
        await form.locator('textarea.masked').waitFor()
      } else {
        await page.keyboard.press('Tab')
        await page.keyboard.type('example value')
      }
      await form.getByLabel('Description').fill('Monthly reports')
      await form.getByText('0 running', { exact: false }).waitFor()
      await page.keyboard.press('Tab')
      assert.ok(await save.evaluate(e => e === document.activeElement && e.getBoundingClientRect().bottom <= innerHeight))
      assert.ok(await dialog.evaluate(e => e.scrollWidth <= e.clientWidth))
      assert.ok(await form.locator('button, input:not([type=file]), select').evaluateAll((buttons, min) =>
        buttons.every(b => b.offsetHeight >= min && b.offsetWidth >= min), phone ? 44 : 24))
      await shot('after')
      let writes = 0
      page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/api/secrets')) writes++ })
      if (phone) await page.route('**/api/secrets', async route => {
        assert.ok((await route.fetch()).ok())
        await route.abort()
      }, { times: 1 })
      else await page.route('**/api/projects/' + id, r => r.fulfill({ status: 503 }), { times: 1 })
      await page.keyboard.press('Enter')
      await form.getByText(phone ? /Found a new secret/ : /Could not confirm project access/).waitFor()
      assert.equal(await form.locator('textarea,input').count(), 0)
      const secret = (await (await api.request.get('secrets')).json()).find(s => s.name === key)
      created.push(secret.id)
      assert.equal(secret.delivery, file ? 'file' : 'env')
      assert.ok(!('value' in secret))
      const rename = !phone && !file
      if (rename) assert.ok((await api.request.post('secrets', { data: { id: secret.id, name: 'OTHER', delivery: 'file' } })).ok())
      await page.keyboard.press('Enter')
      if (rename) {
        await form.getByText(/This secret changed/).waitFor()
        assert.ok(!(await (await api.request.get('projects')).json()).find(p => p.id === id).secretIds.includes(secret.id))
        await form.getByRole('button', { name: /Add OTHER/ }).press('Enter')
        await dialog.getByText(/OTHER added to this project/).waitFor()
      }
      await add.waitFor()
      assert.equal(writes, 1)
      assert.ok((await (await api.request.get('projects')).json()).find(p => p.id === id).secretIds.includes(secret.id))
      assert.ok(await add.evaluate(e => e === document.activeElement))
      await add.press('Enter')
      await form.getByLabel('Name').fill(rename ? 'OTHER' : key)
      if (file || rename) await form.locator('select').selectOption('file')
      await form.locator('[data-secret-conflict]').waitFor()
      assert.ok(await save.isDisabled())
      await page.keyboard.press('Escape')
      await add.waitFor()
      if (phone && !file) {
        const response = await api.request.post('secrets', { data: { name: 'SAVED', delivery: 'env', value: 'sample only' } })
        assert.ok(response.ok())
        const saved = await response.json()
        created.push(saved.id)
        await add.press('Enter')
        await form.getByLabel('Name').fill(key + '_OTHER')
        await page.keyboard.press('Escape')
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await page.locator(`[data-project-menu="${id}"] .menu-btn`).click()
        await page.click(`[data-project-secrets-open="${id}"]`)
        await add.press('Enter')
        await form.getByLabel('Name').fill('SAVED')
        await form.getByRole('button', { name: /Add existing secret/ }).press('Enter')
        await add.waitFor()
        assert.ok((await (await api.request.get('projects')).json()).find(p => p.id === id).secretIds.includes(saved.id))
        assert.equal(writes, 1)
      }
    }
    await page.close()
  }
} finally {
  await api.request.delete('projects/' + id)
  for (const secret of created) await api.request.delete('secrets/' + secret)
  await browser.close()
}
