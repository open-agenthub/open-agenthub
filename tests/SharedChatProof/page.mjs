// See README.md. The switches on the start page, by keyboard, against a real hub.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { at, call, callbackOf, claims, dll, finish, licence, people, same, sql, start, token, until } from './rig.mjs'

const { PLAYWRIGHT, CHROMIUM, FRONTEND, OUT } = process.env
const { chromium } = createRequire(path.join(PLAYWRIGHT, 'x.js'))('playwright-core')
let hub = await start(dll, 8080)
await call(hub, 'admin', 'POST', '/api/admin/license', { token: licence }); await hub.stop(); hub = await start(dll, 8080)
for (const name of ['alice', 'carol']) { await call(hub, name, 'GET', '/api/projects'); people[at(name)] = { id: 'U' + name.toUpperCase(), team_id: 'T1', profile: { email: at(name) } } }
const session = (id, title, project, owner = 'alice') => `INSERT INTO sessions (id, owner, title, mode, claude_session_id, agent_session_id, callback_token, project_id) VALUES ('${id}','${owner}','${title}','Interactive','c-${id}','c-${id}','${callbackOf(id)}',${project ? `'${project}'` : 'NULL'});`
sql(`INSERT INTO projects (id, owner, name) VALUES ('shop','alice','Shop for the summer campaign of the Nuremberg branch'); UPDATE app_users SET telegram_chat_id='22' WHERE owner='carol';
${session('s1', 'Fix the basket of the shop', 'shop')} ${session('s2', 'Rotate the key of the shop and tell the team when it is done', 'shop')} ${session('s3', 'Write the release notes')} ${session('own', 'Plan the week', null, 'carol')}`) // Without a session of their own the page opens the first steps.
await call(hub, 'alice', 'PUT', '/api/ee/projects/shop/shares', { subjectType: 'user', subject: 'carol', role: 'Collaborator' })
await call(hub, 'alice', 'POST', '/api/ee/sessions/s3/shares/users', { recipient: 'carol', role: 'Collaborator' })
const project = () => sql("SELECT enabled FROM project_message_choices WHERE recipient_owner='carol'")
const choice = id => sql(`SELECT enabled FROM session_message_choices WHERE recipient_owner='carol' AND session_id='${id}'`)

const vite = spawn(process.execPath, [FRONTEND + '/node_modules/vite/bin/vite.js', '--port', '5173', '--strictPort', '--host', '127.0.0.1'], { cwd: FRONTEND, stdio: 'ignore' })
process.once('exit', () => vite.kill())
await until('the page', () => fetch('http://127.0.0.1:5173/').then(r => r.ok, () => false), 60000)
const config = await (await fetch(hub.api + '/api/config')).json()
const user = JSON.stringify({ access_token: token('carol', { email: at('carol'), email_verified: true, ...claims.carol }), token_type: 'Bearer', scope: 'openid', expires_at: Math.floor(Date.now() / 1000) + 3600, profile: { sub: 'sub-carol', preferred_username: 'carol' } })
const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
for (const [width, height] of [[1440, 900], [390, 844]]) for (const theme of ['light', 'dark']) {
  sql("DELETE FROM project_message_choices; DELETE FROM session_message_choices")
  const name = `${width} ${theme}`, phone = width === 390
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, isMobile: phone, hasTouch: phone })
  await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [`oidc.user:${config.authority}:${config.clientId}`, user])
  const page = await context.newPage(), errors = []; page.setDefaultTimeout(15000)
  page.on('pageerror', e => errors.push(e.message))
  await page.goto('http://127.0.0.1:5173/')
  const part = page.locator('[data-home-shared]'), toggle = part.locator('[data-shared-project=shop] [role=switch]')
  await toggle.waitFor(); await part.locator('[data-shared-chats]').first().waitFor()
  const picture = async what => { await part.scrollIntoViewIfNeeded(); if (OUT) await page.screenshot({ path: `${OUT}/${width}-${theme}-${what}.png`, fullPage: true }) }
  // Reached with Tab alone, and the focus can be seen.
  const tabTo = async target => { for (let i = 0; i < 80; i++) { if (await target.evaluate(e => e === document.activeElement)) return await target.evaluate(e => { const s = getComputedStyle(e); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 || s.boxShadow !== 'none' }); await page.keyboard.press('Tab') } return 'not reached' }
  same(`${name}: off at first, no choice for its sessions`, [await toggle.getAttribute('aria-checked'), await part.locator('select').count()], ['false', 0])
  await picture('off')
  same(`${name}: the project switch has a visible focus`, await tabTo(toggle), true)
  await page.keyboard.press('Space'); await part.locator('select').first().waitFor()
  same(`${name}: on, and the focus stays`, [project(), await toggle.getAttribute('aria-checked'), await toggle.evaluate(e => e === document.activeElement)], ['t', 'true', true])
  const select = part.getByLabel('Messages for Fix the basket of the shop')
  same(`${name}: a session follows the project`, await select.inputValue(), 'questions')
  same(`${name}: the select has a visible focus`, await tabTo(select), true)
  // Two quick presses pass "Everything" on the way to "Nothing". The last one counts.
  for (const [keys, value, want] of [[['ArrowDown'], 'all', 't'], [['ArrowUp'], 'questions', ''], [['ArrowDown', 'ArrowDown'], 'none', 'f'], [['ArrowUp', 'ArrowUp'], 'questions', '']]) {
    for (const key of keys) await page.keyboard.press(key)
    await until(`${value} saved`, () => choice('s1') === want); await page.waitForTimeout(700)
    same(`${name}: ${keys.join(' ')}`, [await select.inputValue(), choice('s1')], [value, want])
  }
  await page.keyboard.press('ArrowDown'); await until('saved', () => choice('s1') === 't'); await page.waitForTimeout(700); await picture('on')
  // The hub does not answer: the page shows what counts and says why.
  await page.route('**/api/ee/sessions/*/messages', route => route.abort())
  await page.keyboard.press('ArrowDown'); await part.getByRole('alert').waitFor()
  same(`${name}: not saved: the old value, and a reason`, [await select.inputValue(), choice('s1'), (await part.getByRole('alert').innerText()).length > 5], ['all', 't', true])
  await picture('failed'); await page.unroute('**/api/ee/sessions/*/messages')
  const small = await part.locator('button, select').evaluateAll((all, min) => all.map(e => [e.textContent.trim().slice(0, 30), e.getBoundingClientRect()]).filter(([, r]) => r.width < min || r.height < min).map(([t]) => t), phone ? 44 : 24)
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  const overlap = await part.locator('.shared').evaluateAll(rows => rows.some(row => { const r = [...row.children].map(c => c.getBoundingClientRect()); return r.some((a, i) => r.some((b, j) => i < j && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)) }))
  same(`${name}: size, width, overlap, errors`, [small, wide, overlap, errors], [[], 0, false, []])
  await tabTo(toggle); if (await toggle.evaluate(e => e !== document.activeElement)) await toggle.focus()
  await page.keyboard.press('Space'); await until('off', () => project() === 'f')
  await until('no more choice for the other session', async () => await part.locator('select').count() === 0)
  same(`${name}: off again: what was chosen for one session stays`, [choice('s1'), await part.getByRole('switch', { name: /Fix the basket/ }).getAttribute('aria-checked')], ['t', 'true'])
  await context.close()
}
await browser.close(); vite.kill(); await hub.stop(); finish()
