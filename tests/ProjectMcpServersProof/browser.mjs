// The MCP servers of a project in the browser: chosen in the project settings, listed in New task and Edit session,
// changed in two windows at once, and named behind the ⚠ indicator once one is gone. Everything it makes is deleted again. See README.md.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT, API } = process.env
mkdirSync(OUT, { recursive: true })
function api(method, url, body) {
  const out = execFileSync('node', [API, 'alice', method, url, ...(body ? [JSON.stringify(body)] : [])], { env: { ...process.env, MAX: '4000000' } }).toString()
  assert.match(out, /^2/, out.slice(0, 300)); const text = out.slice(4).trim()
  return text ? JSON.parse(text) : null
}
const browser = await chromium.launch()
async function walk(width, theme) {
  const tag = `${width}-${theme}`, phone = width === 390
  const server = name => api('POST', '/api/mcp-servers', { name, kind: 'raw', configJson: '{"type":"http","url":"https://mcp.example.com"}' })
  const docs = server(`docs-${tag}`), old = server(`old-${tag}`)
  const project = api('POST', '/api/projects', { name: `Proof ${tag}`, color: null })
  const session = api('POST', '/api/sessions', { title: `Proof session ${tag}`, agent: 'Claude', authMode: 'ApiKey', mode: 'Interactive', projectId: project.id })
  const secrets = []
  let page
  try {
    const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    page = await context.newPage(); page.setDefaultTimeout(8000)
    const shot = name => page.screenshot({ path: `${OUT}/${name}-${tag}.png` })
    const side = async () => { if (phone) await page.locator('[data-phone-bar] [data-navigation-toggle]').click() }
    await page.goto(UI)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'Sign in as alice' }).click()
    await page.waitForSelector('.shell')

    await side()
    // Its buttons show while the pointer is on the row.
    const row = page.locator(`[data-project-drop="${project.id}"]`)
    if (!phone) await row.hover()
    await page.locator(`[data-project-menu="${project.id}"] .menu-btn`).click()
    await page.click(`[data-project-secrets-open="${project.id}"]`)
    for (const s of [docs, old]) await page.check(`[data-project-mcp="${s.id}"]`)
    await page.locator('[data-project-mcp-applies]').scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await shot('settings')
    await page.click('[data-project-secrets-save]')
    await page.waitForSelector('[data-project-secrets]', { state: 'detached' })
    assert.deepEqual(api('GET', '/api/projects').find(p => p.id === project.id).mcpServers.map(s => s.id), [docs.id, old.id])

    // Two windows: this one opens the settings, the other withdraws "docs" and saves, then this one saves its own change.
    const settings = async target => {
      if (!phone) await target.locator(`[data-project-drop="${project.id}"]`).hover()
      await target.locator(`[data-project-menu="${project.id}"] .menu-btn`).click()
      await target.click(`[data-project-secrets-open="${project.id}"]`)
      await target.waitForSelector(`[data-project-mcp="${docs.id}"]`)
    }
    const selected = () => api('GET', '/api/projects').find(p => p.id === project.id).mcpServers.map(s => s.id)
    await page.reload(); await page.waitForSelector('.shell'); await side()
    await settings(page)
    const other = await context.newPage(); other.setDefaultTimeout(8000)
    await other.goto(UI); await other.waitForSelector('.shell, button:has-text("Sign in")')
    if (await other.getByRole('button', { name: 'Sign in' }).count()) { await other.getByRole('button', { name: 'Sign in' }).click(); await other.getByRole('link', { name: 'Sign in as alice' }).click(); await other.waitForSelector('.shell') }
    if (phone) await other.locator('[data-phone-bar] [data-navigation-toggle]').click()
    await settings(other)
    await other.uncheck(`[data-project-mcp="${docs.id}"]`)
    assert.match(await other.locator('[data-project-mcp-cut-off]').innerText(), /change the credential at the provider/)
    await other.click('[data-project-secrets-save]')
    await other.waitForSelector('[data-project-secrets]', { state: 'detached' })
    await other.close()
    assert.deepEqual(selected(), [old.id])
    await page.uncheck(`[data-project-mcp="${old.id}"]`)
    await page.click('[data-project-secrets-save]')
    await page.waitForSelector('[data-project-changed]')
    assert.deepEqual(selected(), [old.id], 'the outdated save stored something')
    assert.equal(await page.isChecked(`[data-project-mcp="${docs.id}"]`), false)
    assert.equal(await page.isChecked(`[data-project-mcp="${old.id}"]`), false)
    await page.locator('[data-project-changed]').scrollIntoViewIfNeeded()
    await shot('changed-elsewhere')
    // The keyboard stays in the dialog, also right after a save took the focus away.
    for (const key of ['Tab', 'Shift+Tab']) for (let i = 0; i < 12; i++) {
      await page.keyboard.press(key)
      assert.equal(await page.evaluate(() => !!document.activeElement.closest('[role="dialog"]')), true, `${key} ${i} left the dialog`)
    }
    if (phone) for (const box of await page.locator('[role="dialog"] .row button').evaluateAll(all => all.map(b => b.getBoundingClientRect().height)))
      assert.ok(box >= 44, `a button of ${box} px`)
    await page.check(`[data-project-mcp="${docs.id}"]`); await page.check(`[data-project-mcp="${old.id}"]`)
    await page.click('[data-project-secrets-save]')
    await page.waitForSelector('[data-project-secrets]', { state: 'detached' })
    assert.deepEqual(selected().sort(), [docs.id, old.id].sort())
    // The same with secrets: another window adds a new one after this dialog has read the list.
    const secret = name => { const made = api('POST', '/api/secrets', { name, delivery: 'env', value: 'proof' }); secrets.push(made.id); return made.id }
    const granted = () => api('GET', '/api/projects').find(p => p.id === project.id).secretIds
    const x = secret(`X_${width}`)
    await settings(page)
    const y = secret(`Y_${width}`)
    api('PATCH', `/api/projects/${project.id}`, { secretIds: [y] })
    await page.click(`[data-project-secret="${x}"] [data-grant-level="project"]`)
    await page.click('[data-project-secrets-save]')
    await page.waitForSelector('[data-project-changed]')
    assert.deepEqual(granted(), [y])
    assert.equal(await page.locator(`[data-project-secret="${y}"] [aria-checked="true"]`).getAttribute('data-grant-level'), 'project')
    await page.click('[data-project-secrets-save]')
    await page.waitForSelector('[data-project-secrets]', { state: 'detached' })
    assert.deepEqual(granted().sort(), [x, y].sort())
    await settings(page)
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-project-secrets]', { state: 'detached' })
    assert.equal(await page.evaluate(id => !!document.activeElement.closest(`[data-project-menu="${id}"]`), project.id), true, 'focus did not return')

    api('DELETE', `/api/mcp-servers/${old.id}`); old.gone = true
    await page.reload(); await page.waitForSelector('.shell')
    await side()
    if (!phone) await row.hover()
    await page.click(`[data-project-new="${project.id}"]`)
    const list = page.locator('[data-project-mcp-servers]:visible')
    await list.scrollIntoViewIfNeeded()
    assert.match(await list.innerText(), new RegExp(`old-${tag}\\s+⚠ Not added: deleted`))
    assert.match(await list.innerText(), new RegExp(`docs-${tag}`))
    assert.equal(await list.locator('input, button').count(), 0)
    await shot('new-task')

    await side()
    await page.locator('.side').getByText(`Proof session ${tag}`).click()
    await page.locator('[data-session-problems] button, button[data-session-problems]').first().click()
    const note = page.locator('[data-project-mcp-problems]')
    assert.match(await note.innerText(), new RegExp(`Project MCP server “old-${tag}” \\(last known name\\) cannot be used: deleted\\.`))
    await shot('warning')
    console.log(tag, 'ok')
  } catch (e) { await page?.screenshot({ path: `${OUT}/failed-${tag}.png` }); throw e } finally {
    api('DELETE', `/api/sessions/${session.id}`); api('DELETE', `/api/projects/${project.id}`)
    for (const id of secrets) api('DELETE', `/api/secrets/${id}`)
    for (const s of [docs, old]) if (!s.gone) api('DELETE', `/api/mcp-servers/${s.id}`)
  }
}
try { for (const [width, theme] of [[1280, 'light'], [390, 'dark']]) await walk(width, theme) } finally { await browser.close() }
