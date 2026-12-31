// #758 in real Chromium against the real backend and kube-apiserver. `base` and `branch` take
// the same screenshots; `branch` then stores file and environment secrets through the UI, starts
// a session with them and compares sha256 of what the browser sent, what the backend wrote into
// the session's Kubernetes Secrets and what was meant to be sent. Values are synthetic and never
// printed. Run: node browser.mjs <chrome> <out-dir> <base|branch> <admin-kubeconfig>
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import newTask from '../new-task.cjs'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const [executablePath, out, mode, kubeconfig] = process.argv.slice(2)
const branch = mode === 'branch'
const base = 'http://127.0.0.1:' + (branch ? 5174 : 5173)
const sha = s => createHash('sha256').update(s).digest('hex')
const suffix = Date.now().toString(36)

// PEM-shaped and file-shaped synthetic values: LF with a final newline, and CRLF with a byte
// order mark and a non-ASCII comment, the two cases a textarea or a password input change.
const pem = label => `-----BEGIN ${label}-----\n` + Array.from({ length: 12 }, () => randomBytes(48).toString('base64')).join('\n') + `\n-----END ${label}-----\n`
const keyA = pem('PRIVATE KEY'), keyD = pem('OPENSSH PRIVATE KEY')
const confB = '﻿# Zugangsdaten für db.example.com\r\nhost = db.example.com\r\npassword = ' + randomBytes(12).toString('hex') + '\r\n'
const crlfE = 'line one\r\nline two ' + randomBytes(12).toString('hex') + '\r\n\r\n'
const tokenC = 'tok-' + randomBytes(16).toString('hex')

const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] })
const context = await browser.newContext({ baseURL: base })
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
const page = await context.newPage()
page.setDefaultTimeout(15000)
const sent = []
page.on('request', r => { if (r.url().endsWith('/api/secrets') && r.method() === 'POST') sent.push(JSON.parse(r.postData())) })

// A real Ctrl+V from the system clipboard, so the browser builds the paste event itself.
async function paste(target, text) {
  await page.evaluate(t => navigator.clipboard.writeText(t), text)
  await target.focus()
  await page.keyboard.press('Control+V')
}

async function themes(width, name, scrollTo) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme })
    await page.waitForSelector('html[data-theme=' + colorScheme + ']')
    await scrollTo.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await page.waitForTimeout(250)
    await page.screenshot({ path: `${out}/758-${name}-${mode}-${width}-${colorScheme}.png` })
  }
}

// Touch targets, and the value field and its primary action in one viewport: once the action is
// scrolled into view, the end of the field is still visible and not under a sticky header.
async function ux(width, scope, save, field) {
  const min = width === 390 ? 44 : 24
  const sizes = await scope.locator('textarea, button').filter({ visible: true }).evaluateAll(els => els.map(e => [e.textContent.trim() || e.tagName, e.offsetWidth, e.offsetHeight]))
  for (const [label, w, h] of sizes) assert.ok(w >= min && h >= min, `${label} ${w}x${h} at ${width}`)
  await save.evaluate(el => el.scrollIntoView({ block: 'center' }))
  assert.ok(await save.evaluate(el => {
    const r = el.getBoundingClientRect()
    return r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  }), `primary action visible and not covered at ${width}`)
  assert.ok(await field.evaluate(el => {
    const r = el.getBoundingClientRect()
    return document.elementFromPoint(r.left + 20, r.bottom - 8) === el
  }), `value field visible together with the primary action at ${width}`)
  await page.screenshot({ path: `${out}/758-${field === settingsValue ? 'settings' : 'new-session'}-action-${width}.png` })
  return Math.min(...sizes.map(s => s[2]))
}

// ---- Settings → Secrets
await page.goto('/settings/secrets')
await page.locator('[data-secret-add]').click()
await page.locator('[data-secret-name]').fill('key-' + suffix + '.pem')
await page.locator('[data-secret-delivery]').selectOption('file')
const settingsValue = page.locator('[data-secret-value]')
await paste(settingsValue, keyA)
for (const width of [1440, 390]) {
  await themes(width, 'settings', settingsValue)
  if (branch) console.log('settings', width, 'min control height', await ux(width, page.locator('[data-secret-form] :is(.secret-value, .buttons)'), page.locator('[data-secret-save]'), settingsValue))
}
if (branch) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.locator('[data-secret-value-toggle]').click()
  await page.screenshot({ path: `${out}/758-settings-branch-1440-light-shown.png` })
  await page.locator('[data-secret-value-toggle]').click()
  await settingsValue.focus()
  const order = []
  for (let i = 0; i < 3; i++) { await page.keyboard.press('Tab'); order.push(await page.evaluate(() => document.activeElement.textContent.trim() || document.activeElement.id)) }
  assert.deepEqual(order, ['Show', 'Load from file…', 'secret-description'])
  await page.locator('[data-secret-save]').click()
  await page.locator('[data-secret-add]').waitFor()

  // Loaded from a local file through the real file chooser path.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p758-')), 'db.conf')
  fs.writeFileSync(file, confB)
  await page.locator('[data-secret-add]').click()
  await page.locator('[data-secret-name]').fill('db-' + suffix + '.conf')
  await page.locator('[data-secret-delivery]').selectOption('file')
  await page.locator('[data-secret-value-file]').setInputFiles(file)
  await page.locator('[data-secret-value-size]').filter({ hasText: '3 lines' }).waitFor()
  fs.rmSync(path.dirname(file), { recursive: true })
  await page.locator('[data-secret-save]').click()
  await page.locator('[data-secret-add]').waitFor()

  // CRLF pasted, not loaded: the textarea alone would hand back LF.
  await page.locator('[data-secret-add]').click()
  await page.locator('[data-secret-name]').fill('crlf-' + suffix + '.txt')
  await page.locator('[data-secret-delivery]').selectOption('file')
  await paste(page.locator('[data-secret-value]'), crlfE)
  await page.locator('[data-secret-save]').click()
  await page.locator('[data-secret-add]').waitFor()

  await page.locator('[data-secret-add]').click()
  await page.locator('[data-secret-name]').fill('TOKEN_' + suffix.toUpperCase())
  assert.equal(await page.locator('[data-secret-value]').getAttribute('type'), 'password')
  await page.locator('[data-secret-value]').fill(tokenC)
  await page.locator('[data-secret-save]').click()
  await page.locator('[data-secret-add]').waitFor()
}

// ---- New session → + New secret
await page.setViewportSize({ width: 1440, height: 900 })
await page.goto('/')
await newTask.openNewTask(page, { details: true })
await newTask.openSecrets(page)
const inline = page.locator('.inline-secret')
await inline.getByRole('button', { name: '+ New secret' }).click()
await inline.getByLabel('Name').fill('deploy-' + suffix + '.key')
await inline.locator('select').first().selectOption('file')
const inlineValue = inline.locator(branch ? 'textarea' : 'input[type=password]')
await paste(inlineValue, keyD)
for (const width of [1440, 390]) {
  await themes(width, 'new-session', inlineValue)
  if (branch) console.log('new session', width, 'min control height', await ux(width, inline.locator(':is(.secret-value, .actions)'), inline.getByRole('button', { name: 'Save secret' }), inlineValue))
}
if (!branch) { await browser.close(); process.exit(0) }

await page.setViewportSize({ width: 1440, height: 900 })
const created = page.waitForResponse(r => r.url().endsWith('/api/secrets') && r.request().method() === 'POST')
await inline.getByRole('button', { name: 'Save secret' }).click()
await created
const stored = await (await page.request.get('/api/secrets')).json()
const byName = n => stored.find(s => s.name.startsWith(n + suffix))
// The library collapses after every choice, so it is opened again for each secret.
for (const id of [byName('key-').id, byName('db-').id, byName('crlf-').id, stored.find(s => s.name === 'TOKEN_' + suffix.toUpperCase()).id]) {
  await page.locator('[data-library]').click()
  await page.locator(`[data-secret-grant="${id}"] [data-grant-level="session"]`).click()
}
const start = page.waitForResponse(r => r.url().endsWith('/api/sessions') && r.request().method() === 'POST')
await page.locator('[data-submit]').click()
const session = await (await start).json()

// What the browser sent, value by value.
const expected = { ['key-' + suffix + '.pem']: keyA, ['db-' + suffix + '.conf']: confB, ['deploy-' + suffix + '.key']: keyD, ['crlf-' + suffix + '.txt']: crlfE, ['TOKEN_' + suffix.toUpperCase()]: tokenC }
for (const body of sent) assert.equal(sha(body.value), sha(expected[body.name]), 'request body ' + body.name)
assert.equal(sent.length, 5)

// What the backend wrote for the session.
const kubectl = (...args) => execFileSync(process.env.KUBECTL || 'kubectl', ['--kubeconfig', kubeconfig, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8' })
let files
for (let i = 0; i < 30 && !files?.data; i++) {
  files = JSON.parse(kubectl('get', 'secret', 'sessionsecrets-' + session.id, '-o', 'json'))
  if (!files.data) await new Promise(r => setTimeout(r, 1000))
}
const env = JSON.parse(kubectl('get', 'secret', 'sessionenv-' + session.id, '-o', 'json'))
const rows = []
for (const [name, value] of Object.entries(expected)) {
  const isEnv = name.startsWith('TOKEN_')
  const b64 = (isEnv ? env : files).data?.[name]
  assert.ok(b64, 'missing ' + name)
  const got = Buffer.from(b64, 'base64')
  const want = Buffer.from(value, 'utf8')
  assert.equal(sha(got), sha(want), 'secret bytes ' + name)
  rows.push([isEnv ? 'env' : 'file', name.replace(suffix, '<run>').replace(suffix.toUpperCase(), '<RUN>'), want.length, sha(want).slice(0, 16), 'identical'])
}
console.table(rows)

// The pod mounts the whole file Secret at ~/.secrets (key = file name) and reads the variable from it.
const pod = JSON.parse(kubectl('get', 'pod', 'session-' + session.id, '-o', 'json'))
const volume = pod.spec.volumes.find(v => v.name === 'session-secrets')
assert.equal(volume.secret.secretName, 'sessionsecrets-' + session.id)
assert.equal(volume.secret.items, undefined)
const agent = pod.spec.containers[0]
const mount = agent.volumeMounts.find(m => m.name === 'session-secrets')
assert.match(mount.mountPath, /\/\.secrets$/)
const variable = agent.env.find(e => e.name === 'TOKEN_' + suffix.toUpperCase())
assert.equal(variable.valueFrom.secretKeyRef.name, 'sessionenv-' + session.id)
console.log('pod', 'volume', volume.secret.secretName, 'mount', mount.mountPath, 'mode', volume.secret.defaultMode.toString(8), 'env from', variable.valueFrom.secretKeyRef.name)

// Nothing of a value in the page or in browser storage after the saves.
const markers = [keyA.slice(40, 80), keyD.slice(40, 80), crlfE.slice(18, 42), confB.split('password = ')[1].trim(), tokenC]
const leftovers = await page.evaluate(values => {
  const stores = [localStorage, sessionStorage].map(s => Object.keys(s).map(k => s.getItem(k)).join('\n')).join('\n')
  return values.filter(v => stores.includes(v) || document.documentElement.outerHTML.includes(v)).length
}, markers)
assert.equal(leftovers, 0)
console.log('session', session.id, 'ok')
await browser.close()
