// Loads variants without transcribing and prints the largest GPU buffer each one asks for.
// Usage: node buffers.mjs PAGE.html PROFILE_DIR KEY,KEY [CHROME_PATH]
// The values in buffers.json come from here; the page compares them with the adapter limits.
import { chromium } from 'playwright'
import { resolve } from 'node:path'

const [file, profile, keys, chrome] = process.argv.slice(2)
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chrome,
  args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', ...(chrome ? ['--no-sandbox', '--disable-gpu-sandbox'] : [])],
})
const page = await context.newPage()
await page.goto('file://' + resolve(file))
await page.waitForFunction(() => document.getElementById('download').textContent)
for (const key of keys.split(','))
  console.log(key, await page.evaluate(async key => {
    /* global open, byKey, close */
    const model = await open(byKey(key))
    try {
      const ms = await model.load()
      return JSON.stringify({ ms: Math.round(ms), ...model.memory })
    } catch (error) { return String(error) + JSON.stringify(model.memory) } finally { close() }
  }, key))
await context.close()
