// See README.md. Paste, correct and save with the keyboard only, on the real frontend and the real hub.
import assert from 'node:assert/strict'
import { startBackend } from '../SkillBrowserProof/backend.mjs'
import { openBrowser, serveFrontend } from '../SkillBrowserProof/browser.mjs'

const hub = await startBackend('flow.mjs')
let stopFrontend, browser
const step = text => console.log('PASS ' + text)
try {
  stopFrontend = await serveFrontend()
  browser = await openBrowser()
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(8000)
  const writes = []
  page.on('request', request => { if (request.url().includes('/api/') && request.method() !== 'GET') writes.push(request.url()) })
  const names = async () => (await hub.call('GET', '/mcp-servers')).body.map(item => item.name).sort()
  const entry = async name => { const item = (await hub.call('GET', '/mcp-servers')).body.find(one => one.name === name); return JSON.parse(item.configJson) }
  const on = selector => page.waitForFunction(value => document.activeElement?.matches(value), selector)
  const tabTo = async selector => { for (let i = 0; i < 60; i++) { if (await page.evaluate(value => document.activeElement?.matches(value), selector)) return; await page.keyboard.press('Tab') } throw new Error('the keyboard does not reach ' + selector) }
  // A real paste through the browser, not a value set by a script.
  const paste = async text => { await page.evaluate(() => { const box = document.createElement('textarea'); box.id = 'source'; document.body.append(box) })
    await page.locator('#source').fill(text); await page.locator('#source').selectText(); await page.keyboard.press('Control+C'); await page.evaluate(() => document.querySelector('#source').remove())
    await page.locator('[data-mcp-paste]').focus(); await page.keyboard.press('Control+V') }

  await page.goto('http://127.0.0.1:5173/settings/mcp')
  await page.locator('[data-mcp-add]').focus()
  await page.keyboard.press('Enter')
  await page.locator('[data-mcp-form]').waitFor()
  await paste('```json\n' + JSON.stringify({ inputs: [], mcpServers: { 'docs.example': { type: 'http', url: '', headers: { Authorization: 'Bearer abc' }, 'x-own': { a: [1, null] } },
    issues: { command: 'npx', args: ['-y', '@example/issues'], env: { TOKEN: 'YOUR_KEY' } } } }) + '\n```')
  await on('[data-mcp-name]')
  assert.match(await page.locator('[data-mcp-paste-read]').innerText(), /2 servers read.*not stored.*Not used: inputs\./s)
  assert.deepEqual([writes, await names()], [[], []])
  step('a pasted README fills the form and saves nothing')

  await tabTo('[data-mcp-save]')
  await page.keyboard.press('Enter')
  await on('[data-mcp-url]')
  assert.deepEqual([await names(), await page.locator('[data-mcp-url]').getAttribute('aria-invalid')], [[], 'true'])
  step('a missing address takes the focus and nothing is saved')

  await page.keyboard.type('https://docs.example.com/mcp')
  await tabTo('[data-mcp-use-secret]'); await page.keyboard.press('Enter')
  await on('[data-mcp-secret-undo]')
  await tabTo('[data-mcp-save]'); await page.keyboard.press('Enter')
  await on('[data-mcp-add]')
  await page.locator('[data-mcp-row]').nth(1).waitFor()
  assert.deepEqual(await names(), ['docs.example', 'issues'])
  const docs = await entry('docs.example')
  assert.deepEqual(docs, { type: 'http', url: 'https://docs.example.com/mcp', headers: { Authorization: docs.headers.Authorization }, 'x-own': { a: [1, null] } })
  assert.match(docs.headers.Authorization, /^Bearer \$\{MCP_DOCS_EXAMPLE_TOKEN\}$/)
  step('both servers are stored, the unknown field too, and the token is a reference')

  const before = JSON.stringify((await hub.call('GET', '/mcp-servers')).body.find(item => item.name === 'issues').configJson)
  await page.locator('[data-mcp-row]', { hasText: 'issues' }).locator('[data-mcp-edit]').focus()
  await page.keyboard.press('Enter')
  await page.locator('[data-mcp-tab=json]').click()
  await page.locator('[data-mcp-tab=command]').click()
  await page.locator('[data-mcp-desc]').fill('Issue tracker')
  await page.keyboard.press('Enter')
  await page.locator('[data-mcp-form]').waitFor({ state: 'detached' })
  const after = (await hub.call('GET', '/mcp-servers')).body.find(item => item.name === 'issues')
  assert.deepEqual([after.description, JSON.stringify(after.configJson)], ['Issue tracker', before])
  step('a changed description leaves the stored configuration as it was')

  await page.locator('[data-mcp-add]').focus(); await page.keyboard.press('Enter')
  await page.locator('[data-mcp-tab=api]').click()
  await page.locator('[data-mcp-name]').fill('pets'); await page.locator('[data-mcp-spec-url]').fill('https://pets.example.com/openapi.json')
  await page.keyboard.press('Enter')
  const error = page.locator('[data-mcp-form-error]')
  await Promise.race([error.waitFor(), page.locator('[data-mcp-form]').waitFor({ state: 'detached' })])
  if (await error.isVisible()) { assert.equal(await page.locator('[data-mcp-name]').inputValue(), 'pets'); step('the hub refused the API entry, and what was entered is still there: ' + await error.innerText()) }
  else { assert.ok((await names()).includes('pets')); step('an API entry is stored') }
} catch (error) { console.log('FAIL ' + error.message); await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: process.argv[4] + '/failed.png' }); process.exitCode = 1 } finally { await browser?.close(); stopFrontend?.(); hub.stop() }
