// Persistent driver for exploring the app in the session browser before a recording: POST a JS
// body to 127.0.0.1:9333 and it runs with page, ctx, cdp and shot(name) in scope.
// Run: NODE_PATH=/opt/session-agent/node_modules CDP=http://<browser-pod>:9222 node drive.cjs
const { chromium } = require('playwright-core')
const http = require('node:http')
;(async () => {
  const browser = await chromium.connectOverCDP(process.env.CDP)
  const ctx = browser.contexts()[0]
  for (const extra of ctx.pages().slice(1)) await extra.close()
  const page = ctx.pages()[0] || await ctx.newPage()
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  const shot = async name => { await page.screenshot({ path: `${process.env.SHOTS || process.env.HOME + '/rig/shots'}/${name}.png` }); return name }
  http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    try {
      const out = await new Function('page', 'ctx', 'cdp', 'shot', 'errors', `return (async()=>{${body}})()`)(page, ctx, cdp, shot, errors)
      res.end(typeof out === 'string' ? out : JSON.stringify(out, null, 1))
    } catch (e) { res.end('ERR ' + (e.stack || e)) }
  }).listen(9333, '127.0.0.1', () => console.log('driver ready'))
})()
