import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
const before = process.argv.includes('--before')
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    const session = { id: 'proof', title: 'Run reports', phase: 'Running', mode: 'Scheduled',
      uiMode: 'terminal', agent: 'Codex', accessRole: 'Collaborator', sharedBy: 'alice', canWrite: true, canManage: false }
    let stops = 0
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/stop-run')) {
        const target = { launch: 'job-' + stops, pod: 'pod-' + stops }
        if (route.request().method() === 'GET') return route.fulfill({ json: target })
        assert.deepEqual(route.request().postDataJSON(), target)
        stops++
        // Skip the first run's end, as when a background tab wakes up after the next start.
        if (stops === 1) session.title = 'Next occurrence'
        else {
          session.stoppedBy = 'Alex'
          session.phase = 'Succeeded'
        }
        return route.fulfill({ status: 204 })
      }
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/sessions/shared': [session], '/api/sessions/proof': session,
        '/api/sessions/proof/conversation': { entries: [], source: 'native', length: 0 },
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Codex'] }
      }[path] || [] })
    })
    const sockets = new Set()
    const activity = state => JSON.stringify({ type: 'agenthub', subtype: 'activity', state, source: 'hooks' })
    await page.routeWebSocket('**/ws/**', ws => {
      sockets.add(ws)
      ws.onMessage(() => ws.send(activity('working')))
    })
    await page.goto((process.env.ORIGIN || 'http://127.0.0.1:5173') + '/s/proof')
    const stop = page.getByRole('button', { name: 'Stop run', exact: true })
    await page.locator('.terminal-stack').waitFor()
    if (!before) await stop.waitFor()
    await page.evaluate(() => document.fonts.ready)
    await shot(before ? 'before' : 'after')
    if (!before) {
      const box = await stop.boundingBox()
      assert.ok(box.height >= (phone ? 44 : 24) && box.y + box.height <= page.viewportSize().height)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      await stop.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await shot('confirm')
      for (const ws of sockets) ws.send(activity('waiting'))
      await page.locator('[data-workspace-activity][data-state=waiting]').waitFor()
      assert.ok(await dialog.isVisible())
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.ok(await stop.evaluate(el => el === document.activeElement))
      assert.equal(stops, 0)
      await stop.click()
      await dialog.getByRole('button', { name: 'Stop run' }).click()
      await page.getByText('Next occurrence', { exact: true }).filter({ visible: true }).first().waitFor()
      await stop.waitFor()
      assert.equal(stops, 1)
      await stop.click()
      await dialog.getByRole('button', { name: 'Stop run' }).click()
      await page.getByText('Stopped by Alex', { exact: true }).first().waitFor()
      assert.equal(stops, 2)
    }
    console.log(width, theme, stops)
    await page.close()
  }
} finally { await browser.close() }
