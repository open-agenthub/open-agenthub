// node sheet.mjs <pictures> <output> name:columns:height=picture,picture …   Combines pictures into one sheet each.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const { chromium } = createRequire(path.join(path.resolve(process.env.PLAYWRIGHT), 'x.js'))('playwright-core'), [from, to, ...sheets] = process.argv.slice(2)
const LABELS = { list: 'Accounts in Settings → Credentials', form: 'Add setup token', stored: 'After storing', wrong: 'An API key was pasted', replace: 'Replace a refused token', replaced: 'After replacing', menu: 'The other actions', remove: 'Remove asks first', picker: 'New task, list opened', session: 'Running session: switch', refused: 'In a session: token refused', missing: 'In a session: without the extension' }
fs.mkdirSync(to, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox'] })
for (const arg of sheets) {
  const [head, list] = arg.split('='), [name, columns, height] = head.split(':'), page = await browser.newPage({ viewport: { width: 400, height: 400 } })
  const cell = key => { const [, state, width, theme] = key.split('-'); return `<figure style="margin:0"><figcaption style="font:600 20px sans-serif;margin:0 0 6px">${LABELS[state]} · ${width} ${theme}</figcaption><img src="data:image/png;base64,${fs.readFileSync(path.join(from, key + '.png'), 'base64')}" style="display:block;height:${height}px;border:1px solid #888"></figure>` }
  await page.setContent(`<body style="margin:0"><div id="s" style="display:grid;width:max-content;grid-template-columns:repeat(${columns},max-content);gap:24px;padding:20px;background:#fff">${list.split(',').map(cell).join('')}</div>`)
  await page.waitForTimeout(400); const box = await page.locator('#s').boundingBox(); await page.setViewportSize({ width: Math.ceil(box.width), height: Math.ceil(box.height) })
  await page.screenshot({ path: path.join(to, name + '.png') }); await page.close()
}
await browser.close()
