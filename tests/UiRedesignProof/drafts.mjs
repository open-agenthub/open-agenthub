// A message with a pasted picture and a half-written New task survive looking at other pages (#857).
// Needs only the frontend (npx vite): the hub's answers are below, nothing is stored.
//   UI=http://127.0.0.1:5173 PLAYWRIGHT_FROM=<file next to node_modules> OUT=<prefix for pictures> node drafts.mjs
// W=390 for a phone's width and touch, ENGINE=firefox for Firefox.
import { createRequire } from 'node:module'
const { chromium, firefox } = createRequire(process.env.PLAYWRIGHT_FROM)('playwright')
const UI = process.env.UI, out = process.env.OUT
const now = new Date().toISOString()
const s = (id, title) => ({ id, title, phase: 'Pending', mode: 'Interactive', agent: 'Claude', authMode: 'Subscription', uiMode: 'terminal', accessRole: 'Owner', createdAt: now, lastActivityAt: now, repos: [] })
const known = { config: { authority: '', authMode: 'oidc', version: '', gitEnabled: false, browserEnabled: true }, sessions: [s('s1', 'First'), s('s2', 'Second'), { ...s('s3', 'Third'), phase: 'Running', uiMode: 'chat' }], 'sessions/shared': [], projects: [],
  'needs-you': { decisions: [], approvals: [] }, 'admin/access': { isAdmin: false }, 'agents/allowed': { agents: ['Claude'] }, 'credentials/accounts': {}, credentials: { anthropicApiKey: true }, 'session-defaults': { autoApprove: true }, 'mcp-servers': [], secrets: [],
  'me/onboarding': { version: 1, done: [], demoSessionIds: [] } }
const calls = []
let n = 0, fail = 0
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fail++ }
const b = await (process.env.ENGINE === 'firefox' ? firefox : chromium).launch()
const W = +(process.env.W || 1280)
const p = await b.newPage({ viewport: { width: W, height: 800 }, hasTouch: W < 760 })
p.setDefaultTimeout(6000)
await p.route('**/api/**', route => {
  const r = route.request(), name = new URL(r.url()).pathname.replace(/^\/api\//, '')
  if (r.method() !== 'GET') calls.push(r.method() + ' ' + name)
  if (/sessions\/s\d\/files\/reserve$/.test(name) && r.method() === 'POST') { const d = r.postDataJSON(); return route.fulfill({ json: { file: { id: String(++n).padStart(32, '0'), name: d.name }, upload: { kind: 'proxy', url: '/api/up/' + n, method: 'PUT', headers: {} } } }) }
  if (/complete$/.test(name)) return route.fulfill({ json: { id: name.split('/').at(-2), name: 'pasted-image.png', mimeType: 'image/png', size: 68 } })
  return route.fulfill({ json: known[name] ?? (/files$/.test(name) ? { files: [] } : []) })
})
const NAME = { s1: 'First', s2: 'Second', s3: 'Third' }
const menu = async () => { const t = p.locator('[data-navigation-toggle]:visible'); if (await t.count()) { await t.first().click(); await p.waitForTimeout(400) } }
const to = async id => { await menu(); await p.locator('#app-sidebar .side-sessions').getByText(NAME[id], { exact: true }).first().click(); await p.waitForTimeout(600) }
// The chat agent of s3: what it is sent, and an answer only when the check gives one.
const chats = []
await p.routeWebSocket(/\/sessions\/s3\//, ws => {
  ws.onMessage(raw => { const m = JSON.parse(raw); if (m.type === 'chat') chats.push({ ...m, answer: () => ws.send(JSON.stringify({ type: 'agenthub', subtype: 'chat_delivered', clientTurnId: m.clientTurnId }) + '\n') }) })
})
await p.goto(UI + '/')
await p.waitForTimeout(700)
await to('s1')
const box = p.locator('[data-workspace-composer] textarea')
await box.waitFor()
await box.fill('What is wrong here?')
const paste = (field, bytes = 0) => field.evaluate((el, bytes) => {
  const c = document.createElement('canvas'); c.width = c.height = 8
  const bin = atob(c.toDataURL('image/png').split(',')[1]), data = new DataTransfer()
  data.items.add(new File([Uint8Array.from(bin, x => x.charCodeAt(0)), new Uint8Array(bytes)], 'image.png', { type: 'image/png' }))
  const e = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
  if (!e.clipboardData?.files.length) Object.defineProperty(e, 'clipboardData', { value: data })
  el.dispatchEvent(e)
}, bytes)
await paste(box)
await p.waitForTimeout(800)
check(await p.locator('[data-workspace-composer] [data-attachment].is-ready').count() === 1, 'the pasted picture is attached')
await to('s2')
check(await p.locator('[data-workspace-composer] [data-attachment]').count() === 0, 'the other session does not show it')
await to('s1')
check(await box.inputValue() === 'What is wrong here?', 'the text is back')
check(await p.locator('[data-workspace-composer] [data-attachment].is-ready').count() === 1, 'the picture is back')
await p.screenshot({ path: `${out}-composer.png` })
const open = async () => { await menu(); await p.locator('button[data-new-task]:visible').first().click(); await p.waitForTimeout(600) }
await open()
const task = p.locator('textarea[data-new-task]')
await task.fill('Sort the inbox')
await p.locator('[data-rule]').first().uncheck()
await to('s1')
check(await task.count() === 0, 'New task is away')
check(await p.locator('[data-workspace-composer] [data-attachment].is-ready').count() === 1, 'the picture also survives New task')
await open()
check(await task.inputValue() === 'Sort the inbox', 'New task: the text is back')
check(!await p.locator('[data-rule]').first().isChecked(), 'New task: the unticked rule is back')
const box2 = await p.locator('.new-task').boundingBox()
check(box2.width > 200, 'New task is laid out')
await p.screenshot({ path: `${out}-new.png` })
await p.locator('[data-new-cancel], .new-task .row button:not(.primary)').last().click(); await p.waitForTimeout(300)
await open()
check(await task.inputValue() === '', 'Cancel drops it')
check(!calls.some(c => c.startsWith('DELETE')), 'no file was deleted')

await task.fill('Mine')
for (let i = 0; i < 2; i++) {
  await menu(); await p.locator('[data-nav="guide"]:visible').click()
  await p.locator('[data-guide-template] button, button[data-guide-template]').first().click(); await p.waitForTimeout(400)
  check(await task.inputValue() !== 'Mine', 'a task from the guide has its own page')
  await p.locator('[data-new-cancel]').click(); await p.waitForTimeout(300)
}
await open()
check(await task.inputValue() === 'Mine', 'New task: still there after two cancelled tasks from the guide')

// Left before the agent has confirmed the message.
await to('s3')
const chat = p.locator('[data-chat-input]'), send = p.locator('[data-chat-send]')
const write = async () => { await chat.fill('Only once'); await paste(chat); await p.locator('[data-attachment].is-ready').waitFor(); await send.click(); await p.waitForTimeout(100) }
await write()
await to('s1')
await to('s3')
check(await send.isDisabled(), 'chat: a message still on its way cannot be sent again')
chats[0].answer(); await p.waitForTimeout(300)
check(await chat.inputValue() === '' && await p.locator('[data-attachment]').count() === 0, 'chat: once confirmed, text and picture are gone')
await write()
await to('s1')
chats[1].answer(); await p.waitForTimeout(300)
await to('s3')
check(await chat.inputValue() === '' && await p.locator('[data-attachment]').count() === 0, 'chat: confirmed meanwhile, it does not come back')
check(chats.length === 2, 'chat: each message was sent once')

await paste(chat, 24 * 1024 * 1024)
await p.locator('[data-attachment-error]').waitFor()
if (W < 760) {
  // Where a finger lands counts, not what is drawn.
  const small = await p.locator('[data-attachment-remove]').evaluateAll(all => all.map(el => { const r = el.getBoundingClientRect(); return [r.width, r.height] }).filter(([w, h]) => w < 44 || h < 44))
  check(!small.length, `Remove is 44 x 44 for a finger ${JSON.stringify(small)}`)
}
await p.screenshot({ path: `${out}-rejected.png` })
await b.close(); console.log(fail ? `${fail} failed` : 'all passed')
