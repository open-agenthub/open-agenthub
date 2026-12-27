// Measures the model picker's box on a phone in Chromium, against a running hub and session.
// Run: UI=https://<host> ID=<running session> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node phone-picker.mjs
// Exits 1 when any part of the open picker is outside the screen.
import { createRequire } from 'node:module'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM)('playwright')
const { UI, ID, OUT } = process.env, b = await chromium.launch()
await Promise.all(['light', 'dark'].map(async theme => {
  const c = await b.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, hasTouch: true, isMobile: true, colorScheme: theme, reducedMotion: 'reduce' })
  await c.addInitScript(t => localStorage.setItem('agenthub.theme', t), theme)
  const p = await c.newPage()
  await p.goto(UI); await p.getByRole('button', { name: 'Sign in' }).click(); await p.getByRole('link', { name: 'Sign in as alice' }).click()
  await p.waitForSelector('.shell'); await p.goto(`${UI}/s/${ID}`); await p.waitForSelector('[data-model-switch-toggle]'); await p.waitForTimeout(500)
  await p.tap('[data-model-switch-toggle]'); await p.waitForTimeout(400)
  const r = await p.locator('[data-model-switch-pop]').boundingBox()
  await p.screenshot({ path: `${OUT}/picker-390-${theme}.png` })
  const inside = r.x >= 0 && r.y >= 0 && r.x + r.width <= 390 && r.y + r.height <= 844
  if (!inside) process.exitCode = 1
  console.log(theme, JSON.stringify(r), inside ? 'INSIDE' : 'OUTSIDE')
}))
await b.close()
