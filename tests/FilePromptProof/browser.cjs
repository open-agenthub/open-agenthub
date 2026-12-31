const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core')
const assert = require('node:assert/strict')
const origin = process.env.UI || 'http://127.0.0.1:5987'
const agent = process.env.AGENT || 'Claude'
const port = Number(process.env.PORT || 17694)
const dir = process.env.FILES
assert.ok(dir && process.env.LOCAL_FIXTURE === 'yes')
;(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  try {
    const width = Number(process.env.WIDTH || 1440)
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } })
    page.on('pageerror', console.error)
    await page.goto(origin + '/src/theme.css')
    await page.setContent('<meta name="viewport" content="width=device-width"><main id="app"></main>')
    await page.addStyleTag({ path: 'frontend/node_modules/@xterm/xterm/css/xterm.css' })
    await page.evaluate(async ({ agent, port, theme }) => {
      document.documentElement.dataset.theme = theme
      window.framesSent = []
      window.WebSocket = class extends WebSocket {
        constructor(url, protocols) {
          if (!String(url).includes('/ws/sessions/')) super(url, protocols)
          else super('ws://127.0.0.1:' + port + '/', 'tty')
        }
        send(data) {
          if (this.protocol === 'tty' && JSON.parse(data).type === 'input') window.framesSent.push(JSON.parse(data).data)
          super.send(data)
        }
      }
      await import('/src/fonts.js')
      await document.fonts.load('13px "JetBrains Mono"')
      await import('/src/theme.css')
      await import('/src/style.css')
      const { default: Pane } = await import('/src/components/TerminalPane.vue')
      const { createApp, h } = await import(performance.getEntriesByType('resource').find(r => r.name.includes('/deps/vue.js')).name)
      createApp({ render: () => h(Pane, { session: { id: 'demo', phase: 'Running', agent },
        style: 'height:95vh', ref: el => { window.pane = el }, onStatus: s => { window.state = s } }) }).mount('#app')
    }, { agent, port, theme: process.env.THEME || 'light' })
    await page.waitForFunction(() => window.state === 'connected')
    await page.waitForTimeout(2000)
    const result = await page.evaluate(async ({ paths, text }) => {
      try { await window.pane.submitMessage(text, { paths }) } catch (e) { return e.message }
    }, { paths: process.argv.slice(2).map(name => dir + '/' + name), text: process.env.TEXT || '' })
    await page.waitForTimeout(2000)
    const frames = await page.evaluate(() => window.framesSent)
    console.log(agent, width, result, frames)
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
    assert.equal(result, undefined)
    assert.equal(frames.filter(frame => frame === '\r').length, 1)
  } finally { await browser.close() }
})()
