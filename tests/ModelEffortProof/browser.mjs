import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright-core')
const browser = await chromium.launch()
try {
  for (const width of [390, 1440]) for (const theme of ['light', 'dark']) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 },
      hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    await page.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
    const session = { id: 'proof', title: 'Review the report', phase: 'Running', mode: 'Interactive',
      modelName: 'opus', uiMode: 'terminal', agent: 'Claude', canWrite: true, canManage: true }
    let effort, socket
    const activity = () => JSON.stringify({ type: 'agenthub', subtype: 'activity', state: 'idle', source: 'hooks', ready: true, effort })
    const models = ['opus', 'sonnet', 'haiku'].map(id => ({ id, label: id[0].toUpperCase() + id.slice(1),
      capabilities: { reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] } }))
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/model/effort')) {
        const input = route.request().postDataJSON()
        assert.deepEqual(input, { model: 'opus', effort: 'high' })
        effort = input.effort
        socket.send(activity())
        return route.fulfill({ json: { ...input, mode: 'live' } })
      }
      return route.fulfill({ json: {
        '/api/config': { authority: '' }, '/api/sessions': [session], '/api/sessions/proof': session,
        '/api/sessions/proof/models': { canSwitch: true, canSwitchEffort: true, selected: 'opus', switchMode: 'live',
          catalog: { state: 'ok', models } },
        '/api/sessions/proof/conversation': { entries: [], source: 'native', length: 0 },
        '/api/credentials': {}, '/api/agents/allowed': { agents: ['Claude'] }
      }[path] || [] })
    })
    await page.routeWebSocket('**/ws/**', ws => {
      ws.onMessage(() => { socket = ws; ws.send(activity()) })
    })
    await page.goto(process.env.ORIGIN + '/s/proof')
    const toggle = page.locator('[data-model-switch-toggle]:visible').first()
    await toggle.waitFor()
    await page.waitForTimeout(500)
    await toggle.focus()
    await page.keyboard.press('Enter')
    const picker = page.locator('[data-model-switch-pop]:visible')
    await picker.waitFor()
    const shot = name => page.screenshot({ path: process.env.OUT + '/' + [name, width, theme].join('-') + '.png' })
    await shot('before')
    effort = 'medium'
    socket.send(activity())
    const choice = picker.locator('select')
    await choice.waitFor()
    await shot('after')
    const box = await picker.boundingBox()
    assert.ok(box.x >= 0 && box.y >= 0 && box.y + box.height <= page.viewportSize().height)
    assert.ok((await choice.boundingBox()).height >= (phone ? 44 : 24))
    await choice.selectOption('high')
    await page.waitForFunction(() => document.querySelector('[data-model-effort]')?.value === 'high')
    effort = 'medium'
    socket.send(activity())
    await page.waitForFunction(() => document.querySelector('[data-model-effort]')?.value === 'medium')
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
    console.log(width, theme, box)
    await page.close()
  }
} finally { await browser.close() }
