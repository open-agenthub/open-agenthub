// See README.md. The form in Project settings (real hub), New task and Edit session (the request is caught, no cluster).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { startBackend } from '../SkillBrowserProof/backend.mjs'
import { openBrowser, serveFrontend } from '../SkillBrowserProof/browser.mjs'

const hub = await startBackend('places.mjs')
const out = process.argv[4] + '/shots'
fs.mkdirSync(out, { recursive: true })
let stopFrontend, browser, page
const step = text => console.log('PASS ' + text)
const KEPT = '{"inputs":[],  "mcpServers":{"docs":{"url":"https://docs.example.com/mcp","x-own":{"n":null}},"old":{"url":"${DOCS_URL}/mcp"},"odd":{}}}'
const PASTED = '{"mcpServers":{"issues":{"command":"npx","args":["-y","@example/issues"],"env":{"TOKEN":"YOUR_KEY"}}}}'
const session = { id: 's1', title: 'Fix the checkout', owner: 'dev', mode: 'Interactive', uiMode: 'terminal', phase: 'Stopped', agent: 'Claude', authMode: 'Subscription', repos: [], createdAt: '2026-12-31T08:00:00Z', canResume: true,
  cpu: '500m', memory: '1Gi', browser: { state: 'Stopped' }, mcpServerIds: [], allowedTools: [], secretGrants: [], secretIds: [], effectiveSecrets: [], mcpConfigJson: KEPT, hasMcp: true }
const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
try {
  stopFrontend = await serveFrontend()
  browser = await openBrowser()
  const project = (await hub.call('POST', '/projects', { name: 'Shop', color: '#2244ee' })).body
  for (const width of [1440, 390]) {
    page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 })
    page.setDefaultTimeout(8000)
    const sent = []
    await page.route(/\/api\/sessions(?:\/s1)?$/, route => {
      if (route.request().method() !== 'GET') { sent.push(route.request().postDataJSON()); return route.fulfill(json({ ...session, id: 's1' })) }
      return route.fulfill(json(route.request().url().endsWith('/s1') ? session : [session]))
    })
    // The hub reads secrets from the cluster.
    await page.route(/\/api\/secrets$/, route => route.fulfill(json([])))
    const paste = async text => { await page.evaluate(() => { const box = document.createElement('textarea'); box.id = 'source'; (document.querySelector('[role=dialog]') || document.body).append(box) })
      await page.locator('#source').fill(text); await page.locator('#source').selectText(); await page.keyboard.press('Control+C'); await page.evaluate(() => document.querySelector('#source').remove())
      await page.locator('[data-mcp-paste]').focus(); await page.keyboard.press('Control+V'); await page.locator('[data-mcp-paste-read]').waitFor() }
    const look = async (name, selector) => {
      await page.locator(selector).first().evaluate(box => box.scrollIntoView({ block: 'start' }))
      await page.waitForTimeout(200)
      await page.screenshot({ path: `${out}/${name}-${width}.png` })
      await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForSelector('html[data-theme=dark]')
      // Buttons fade into their new colour; a picture at once shows them almost invisible.
      await page.waitForTimeout(600)
      await page.screenshot({ path: `${out}/${name}-${width}-dark.png` })
      await page.emulateMedia({ colorScheme: 'light' })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' scrolls sideways')
      const small = await page.locator(selector).first().evaluate(box => [...box.querySelectorAll('button, .tick, input:not([type=checkbox]), textarea')].filter(e => e.offsetParent && !e.closest('[data-glossary]')).map(e => [e.textContent.trim().slice(0, 20) || e.id, Math.round(e.getBoundingClientRect().height)]).filter(([, h]) => h < (matchMedia('(pointer: coarse)').matches ? 44 : 24)))
      assert.deepEqual(small, [], `${name} ${width}: too small`)
    }
    const menu = async () => { if (width === 390) await page.locator('[data-navigation-toggle]').first().click() }

    await page.goto('http://127.0.0.1:5173/')
    await page.waitForTimeout(700)
    const create = page.getByRole('button', { name: 'New task' }).first()
    if (!await create.isVisible()) await menu()
    await create.click()
    await page.locator('textarea').first().fill('Fix the checkout')
    await page.locator('[data-mcp-add-own]').click()
    await paste(PASTED)
    await look('new-task', '[data-mcp-own]')
    await page.locator('[data-mcp-command]').fill('')
    await page.locator('[data-submit]').click()
    await page.waitForFunction(() => document.activeElement?.matches('[data-mcp-command]'))
    assert.equal(sent.length, 0)
    await page.locator('[data-mcp-command]').fill('npx')
    step(`${width} New task: a missing command takes the focus and nothing is sent`)
    if (await page.locator('[data-submit]').isEnabled()) { await page.locator('[data-submit]').click(); await page.waitForTimeout(600) }
    assert.equal(sent.length, 1, 'New task did not send: ' + await page.locator('.err, [role=alert]').allInnerTexts())
    assert.deepEqual(JSON.parse(sent[0].mcpConfigJson), JSON.parse(PASTED))
    step(`${width} New task: the pasted server is in the request`)

    await page.goto('http://127.0.0.1:5173/s/s1')
    await page.getByRole('button', { name: /^Session actions/ }).last().click()
    await page.locator('[data-edit-session]').click()
    await page.locator('[data-mcp-own]').waitFor()
    await page.locator('[data-mcp-url]').waitFor()
    await look('edit', '[data-mcp-own]')
    sent.length = 0
    await page.locator('[data-submit]').click()
    await page.waitForTimeout(500)
    assert.deepEqual(sent.map(body => body.mcpConfigJson), [KEPT])
    step(`${width} Edit session: what was only looked at is sent back as it was, also servers the form would refuse as new`)

    await page.goto('http://127.0.0.1:5173/')
    await page.waitForTimeout(700)
    if (!await page.locator(`[data-project-menu="${project.id}"]`).first().isVisible()) await menu()
    await page.locator(`[data-project-menu="${project.id}"] button, button[data-project-menu="${project.id}"]`).first().focus()
    await page.keyboard.press('Enter')
    await page.locator(`[data-project-secrets-open="${project.id}"]`).click()
    await page.locator('[data-project-mcp-add]').click()
    await paste(PASTED.replace('issues', 'issues-' + width))
    await look('project', '[data-mcp-form]')
    await page.locator('[data-mcp-save]').click()
    await page.waitForFunction(() => document.activeElement?.matches('[data-project-mcp-add]'))
    const servers = async () => (await hub.call('GET', '/projects')).body.find(one => one.id === project.id).mcpServers.map(server => server.name)
    assert.ok(!(await servers()).includes('issues-' + width))
    await page.locator('[data-project-secrets-save]').click()
    await page.locator('[data-project-secrets]').waitFor({ state: 'detached' })
    assert.ok((await servers()).includes('issues-' + width))
    step(`${width} Project settings: in the library at once, in the project after Save`)
    await page.close()
  }
} catch (error) { console.log('FAIL ' + error.message); await page?.screenshot({ path: out + '/failed.png' }); process.exitCode = 1 } finally { await browser?.close(); stopFrontend?.(); hub.stop() }
