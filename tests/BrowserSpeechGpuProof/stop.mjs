// Presses Stop at different moments and checks that the page becomes usable again each time.
// Usage: node stop.mjs PAGE.html PROFILE_DIR
import { chromium } from 'playwright'
import { resolve } from 'node:path'

const [file, profile] = process.argv.slice(2)
const context = await chromium.launchPersistentContext(profile)
const page = await context.newPage()
await page.goto('file://' + resolve(file) + '#clips=en-5-0&passes=1')
await page.waitForFunction(() => document.getElementById('download').textContent)
for (const delay of [0, 20, 100, 300, 800, 2000, 3500]) {
  await page.waitForFunction(() => !document.getElementById('run').disabled)
  await page.evaluate(ms => new Promise(done => {
    document.getElementById('run').click()
    setTimeout(() => { document.getElementById('stop').click(); done() }, ms)
  }), delay)
  await page.waitForFunction(() => /^(Stopped|Finished)/.test(document.getElementById('status').textContent), null, { timeout: 15000 })
  console.log(delay + ' ms:', await page.textContent('#status'))
}
await page.click('#run')
await page.waitForFunction(() => /^Finished/.test(document.getElementById('status').textContent), null, { timeout: 60000 })
console.log('run after stopping:', (await page.inputValue('#text')).split('\n').at(-1))
await context.close()
