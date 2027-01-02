// Drives the built page in Chromium. Usage:
//   node run.mjs PAGE.html PROFILE_DIR MODELS [option=value ...]
// MODELS is a comma-separated list of keys from models.json, or auto:KEY for the automatic mode.
// Options: gpu=none|software, chrome=PATH, clips=de-5-0,en-5-0, passes=1, trust=1 (accept the
// software adapter as if it were a real card), fail=PATTERN (abort matching downloads),
// crash=warm|clip (kill the GPU process during that stage), shot=FILE.png
import { chromium } from 'playwright'
import { resolve } from 'node:path'

const [page_, profile, models, ...rest] = process.argv.slice(2)
const o = Object.fromEntries(rest.map(r => r.split(/=(.*)/s)))
const args = o.gpu === 'software' ? ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'] : []
if (o.chrome) args.push('--no-sandbox', '--disable-gpu-sandbox')
const context = await chromium.launchPersistentContext(profile, {
  args, executablePath: o.chrome, viewport: { width: Number(o.width ?? 1280), height: 900 }, colorScheme: o.scheme ?? 'light',
})
const hosts = new Set()
context.on('request', r => { if (/^https?:/.test(r.url())) hosts.add(new URL(r.url()).host) })
if (o.fail) await context.route(new RegExp(o.fail), route => route.abort())
const page = await context.newPage()
page.on('pageerror', e => console.error('pageerror', e.message))
page.on('console', m => { if (['error', 'warning'].includes(m.type())) console.error('console', m.text().slice(0, 300)) })
if (o.trust) await page.addInitScript(() => Object.defineProperty(GPUAdapterInfo.prototype, 'isFallbackAdapter', { get: () => false }))
await page.goto('file://' + resolve(page_) + '#' + new URLSearchParams({ ...(o.clips && { clips: o.clips }), ...(o.passes && { passes: o.passes }) }))
await page.waitForFunction(() => document.getElementById('download').textContent)
if (models.startsWith('auto:')) {
  await page.check('input[value=auto]')
  // base is not offered as the larger model, but it is the only one a software adapter can run
  // in reasonable time, so the proof adds it.
  await page.evaluate(key => {
    if (![...document.getElementById('auto-model').options].some(o => o.value === key))
      document.getElementById('auto-model').append(new Option(key, key))
  }, models.slice(5))
  await page.selectOption('#auto-model', models.slice(5))
} else {
  await page.evaluate(() => { document.getElementById('more').open = true })
  for (const id of await page.locator('#models input:checked').evaluateAll(l => l.map(i => i.id))) await page.uncheck('#' + id)
  for (const key of models.split(',')) await page.check('#pick-' + key)
}
await page.waitForTimeout(500)
console.log(await page.textContent('#download'))
await page.click('#run')
if (o.crash) {
  const stage = { warm: 'warm-up clip', clip: ', pass 1' }[o.crash]
  await page.waitForFunction(s => document.getElementById('status').textContent.includes(s), stage, { timeout: 0, polling: 50 })
  await page.waitForTimeout(300)
  await (await context.browser().newBrowserCDPSession()).send('Browser.crashGpuProcess').catch(() => {})
  console.log('GPU process killed during:', await page.textContent('#status'))
}
const started = Date.now()
let shown = ''
const ticker = setInterval(async () => {
  const now = await page.textContent('#status').catch(() => shown)
  if (now.replace(/\d+(\.\d+)? [MG]B of/, '') === shown.replace(/\d+(\.\d+)? [MG]B of/, '')) return
  shown = now
  console.error(((Date.now() - started) / 1000).toFixed(0) + ' s', now)
}, 1000)
await page.waitForFunction(() => /^(Finished|Stopped)/.test(document.getElementById('status').textContent), null, { timeout: 0, polling: 500 })
clearInterval(ticker)
console.log(await page.inputValue('#text'))
console.log('hosts contacted:', [...hosts].join(', ') || 'none')
if (o.shot) await page.screenshot({ path: o.shot, fullPage: true })
await context.close()
