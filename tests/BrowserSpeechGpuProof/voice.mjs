// Records a WAV file through a fake microphone and transcribes it with base on the processor.
// Also checks the copied text. Usage: node voice.mjs PAGE.html PROFILE_DIR SPEECH.wav
import { chromium } from 'playwright'
import { resolve } from 'node:path'

const [file, profile, wav] = process.argv.slice(2)
const context = await chromium.launchPersistentContext(profile, {
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + resolve(wav) + '%noloop'],
})
const page = await context.newPage()
page.on('pageerror', e => console.error('pageerror', e.message))
// file:// pages cannot be granted clipboard access by the test driver, so capture the call.
await page.addInitScript(() => { navigator.clipboard.writeText = async text => { window.copiedText = text } })
await page.goto('file://' + resolve(file))
await page.waitForFunction(() => document.getElementById('download').textContent)
await page.selectOption('#language', 'de')
await page.click('#record')
await page.waitForTimeout(7000)
await page.click('#record')
await page.waitForFunction(() => !document.getElementById('transcribe').disabled)
await page.click('#transcribe')
await page.waitForFunction(() => /^Finished/.test(document.getElementById('status').textContent), null, { timeout: 90000 })
console.log(await page.innerText('#voice'))
for (const include of [false, true]) {
  await page.setChecked('#include-voice', include)
  await page.click('#copy')
  console.log(include ? 'with text:' : 'default:', (await page.evaluate(() => window.copiedText)).split('\n').slice(-1)[0])
}
await context.close()
