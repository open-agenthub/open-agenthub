// The MCP servers of a project in the browser: chosen in the project settings, listed in New task and Edit session,
// and named behind the ⚠ indicator once one is gone. Everything it makes is deleted again. See README.md.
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

    api('DELETE', `/api/mcp-servers/${old.id}`); old.gone = true
    await page.reload(); await page.waitForSelector('.shell')
    await side()
    if (!phone) await row.hover()
    await page.click(`[data-project-new="${project.id}"]`)
    const list = page.locator('[data-project-mcp-servers]:visible')
    await list.scrollIntoViewIfNeeded()
    assert.match(await list.innerText(), new RegExp(`docs-${tag}[\\s\\S]*old-${tag}\\s+⚠ Not added: deleted`))
    assert.equal(await list.locator('input, button').count(), 0)
    await shot('new-task')

    await side()
    await page.locator('.side').getByText(`Proof session ${tag}`).click()
    await page.locator('[data-session-problems] button, button[data-session-problems]').first().click()
    const note = page.locator('[data-project-mcp-problems]')
    assert.match(await note.innerText(), new RegExp(`Project MCP server “old-${tag}” was not added: deleted\\.`))
    await shot('warning')
    console.log(tag, 'ok')
  } catch (e) { await page?.screenshot({ path: `${OUT}/failed-${tag}.png` }); throw e } finally {
    api('DELETE', `/api/sessions/${session.id}`); api('DELETE', `/api/projects/${project.id}`)
    for (const s of [docs, old]) if (!s.gone) api('DELETE', `/api/mcp-servers/${s.id}`)
  }
}
try { for (const [width, theme] of [[1280, 'light'], [390, 'dark']]) await walk(width, theme) } finally { await browser.close() }
