// See README.md. The two buttons of the session page against the real hub, a real kube-apiserver, PostgreSQL and object
// storage. This script stands in for the node and the runtime: it marks pods, uploads a saved state and sends the answer.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { CHROMIUM, PLAYWRIGHT, KUBECTL, ADMIN_KUBECONFIG, OUT, MODULES } = process.env
const { chromium } = createRequire(path.join(path.resolve(PLAYWRIGHT), 'x.js'))('playwright-core')
const SETTING = 'AGENTHUB_PROJECT_SETTINGS', repo = 'https://git.example.com/team/shop.git'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const k = (...args) => execFileSync(KUBECTL, ['--kubeconfig', ADMIN_KUBECONFIG, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const pod = id => { try { return JSON.parse(k('get', 'pod', 'session-' + id, '-o', 'json')) } catch { return null } }
const envOf = p => Object.fromEntries((p.spec.containers.find(c => c.name === 'agent').env || []).map(e => [e.name, e.value]))
async function api(method, route, body) {
  const response = await fetch('http://127.0.0.1:8080/api' + route, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}
let failed = 0
const check = (ok, what, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok || !detail ? '' : ' — ' + detail}`) }
async function until(what, test, ms = 40000) { for (const end = Date.now() + ms; Date.now() < end;) { const found = await test(); if (found) return found; await sleep(300) } throw new Error('timeout: ' + what) }
const status = (p, value) => k('patch', 'pod', p.metadata.name, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status: value }))

/** What node and runtime do at a start: saved state, running, and the answer about the settings. */
async function startPod(id, { notUid, answer, startedAt = new Date().toISOString() }) {
  const p = await until('a pod for ' + id, () => { const found = pod(id); return found && found.metadata.uid !== notUid && !found.metadata.deletionTimestamp && found })
  const env = envOf(p), dir = fs.mkdtempSync(path.join(OUT, 'state-'))
  fs.writeFileSync(dir + '/conversation.txt', 'x'); execFileSync('tar', ['-czf', dir + '.tgz', '-C', dir, '.'])
  if (env.AGENTHUB_STATE_PUT_URL) execFileSync('curl', ['-fsS', '--max-time', '30', '-T', dir + '.tgz', env.AGENTHUB_STATE_PUT_URL])
  status(p, { phase: 'Running', podIP: '127.0.0.1', podIPs: [{ ip: '127.0.0.1' }], containerStatuses: [{ name: 'agent', image: 'x', imageID: 'x', ready: true, restartCount: 0, state: { running: { startedAt } } }] })
  if (answer) {
    const response = await fetch(env.AGENTHUB_CALLBACK_URL + '/repository-settings-report', { method: 'POST', body: JSON.stringify(answer),
      headers: { 'content-type': 'application/json', 'X-Agent-Token': env.AGENTHUB_CALLBACK_TOKEN, 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH || '' } })
    check(response.status === 204, 'the hub takes the answer of the runtime', String(response.status))
  }
  return { uid: p.metadata.uid, setting: env[SETTING] }
}

/** session_create of the agent's own tool server, as the runtime image has it, with the variables of this session's pod. */
async function spawnChild(parent, url, more) {
  const tool = path.join(OUT, 'tool')
  if (!fs.existsSync(tool)) { fs.cpSync(new URL('../../agent-runtime/sessions', import.meta.url), tool + '/sessions', { recursive: true }); fs.symlinkSync(path.resolve(MODULES), tool + '/node_modules') }
  const sdk = name => import(pathToFileURL(path.join(path.resolve(MODULES), '@modelcontextprotocol/sdk/dist/esm/client', name)))
  const { Client } = await sdk('index.js'), { StdioClientTransport } = await sdk('stdio.js')
  const client = new Client({ name: 'proof', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [tool + '/sessions/server.mjs'], env: { PATH: process.env.PATH, ...envOf(pod(parent)) } }))
  try { return JSON.parse((await client.callTool({ name: 'session_create', arguments: { title: 'child', agent: 'Claude', authMode: 'ApiKey', repos: [{ url }], ...more } })).content[0].text) } finally { await client.close() }
}

const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.setDefaultTimeout(15000)
const open = async id => { await page.goto('http://127.0.0.1:5173/s/' + id); await page.waitForTimeout(1500) }
const create = (title, more) => api('POST', '/sessions', { title, mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', repos: [{ url: repo }], ...more })
const note = '[data-repository-settings-note]:visible', button = '[data-repository-settings-allow]:visible'
const leftOut = { leftOut: ['.mcp.json', '.claude/settings.json'], present: [], own: [] }
try {
  const before = await create('before the choice')
  check((await startPod(before.id, {})).setting === '1' && (await api('GET', '/sessions/' + before.id)).repositorySettings == null, 'a request without the field starts with the settings, and stores no choice')

  const one = await create('left out', { repositorySettings: false })
  const first = await startPod(one.id, { answer: leftOut })
  check(first.setting === '0', 'the pod is told to leave them out', first.setting)
  await open(one.id)
  check(await page.locator('[data-session-problems]').count() === 0, 'what was left out is not counted as a problem')
  await page.getByRole('button', { name: /^Session actions/ }).click()
  check((await page.locator(note).innerText()).includes('.mcp.json, .claude/settings.json'), 'the session\'s menu names the files')
  await page.screenshot({ path: OUT + '/hub-menu.png' })
  await page.locator(button).click()
  check((await api('GET', '/sessions/' + one.id)).repositorySettings === false && pod(one.id).metadata.uid === first.uid, 'the first click changes nothing')
  await page.locator(button).click()
  // No runtime answers here, so the page warns about the save first, as it does for every restart.
  await page.getByRole('button', { name: 'Keep running' }).click()
  await page.getByText('Saved. The repository’s agent settings are used from the next start.').waitFor()
  const kept = await api('GET', '/sessions/' + one.id)
  check(kept.repositorySettings === true && kept.repositorySettingsPendingRestart && pod(one.id).metadata.uid === first.uid, '"Keep running" saves the choice and restarts nothing')
  if (!await page.locator('[data-edit-session]').isVisible()) await page.getByRole('button', { name: /^Session actions/ }).click()
  await page.locator('[data-edit-session]').click()
  await page.locator('[data-repository-settings]').waitFor({ state: 'attached' })
  check(await page.locator('[data-repository-settings]').isChecked(), 'Edit shows the new choice')
  const restart = page.locator('[data-resources-restart]')
  check((await restart.innerText()).includes('repository setting'), 'and offers the restart it waits for', await restart.innerText().catch(() => ''))
  await restart.locator('input').check()
  await page.locator('[data-submit]').click()
  await page.getByRole('button', { name: 'Restart anyway' }).click()
  await until('the old pod to go', () => pod(one.id)?.metadata.uid !== first.uid)
  const second = await startPod(one.id, { notUid: first.uid })
  check(second.setting === '1', 'the restart starts the session with the settings', second.setting)
  const after = await api('GET', '/sessions/' + one.id)
  check(after.repositorySettings === true && !after.repositorySettingsPendingRestart && after.repositorySettingsReport == null, 'the choice is stored, nothing waits for a restart, and the old answer is gone', JSON.stringify([after.repositorySettings, after.repositorySettingsPendingRestart, after.repositorySettingsReport]))
  check((await api('GET', '/repository-settings'))['git.example.com/team/shop'] === true, 'the choice is the next default for this repository')

  const two = await create('could not leave out', { repositorySettings: false })
  const broken = await until('a pod', () => pod(two.id))
  const message = 'The session did not start, because the agent settings of the repository could not be left out. Start it again, or edit the session and allow the repository\'s agent settings. Reason: fatal: Unable to create \'/workspace/repo/.git/index.lock\': File exists.'
  status(broken, { phase: 'Failed', containerStatuses: [{ name: 'agent', image: 'x', imageID: 'x', ready: false, restartCount: 0, state: { terminated: { exitCode: 1, reason: 'Error', message } } }] })
  await until('the hub to see the failure', async () => (await api('GET', '/sessions/' + two.id)).phase === 'Failed')
  await open(two.id)
  await page.locator('[data-session-problems] button').first().click()
  check((await page.locator(button).innerText()).trim() === 'Use them and start again', 'a failed session offers to use them')
  await page.screenshot({ path: OUT + '/hub-failed.png' })
  await page.locator(button).click()
  const again = await startPod(two.id, { notUid: broken.metadata.uid })
  check(again.setting === '1' && (await api('GET', '/sessions/' + two.id)).repositorySettings === true, 'one click starts it again with the settings', again.setting)

  const three = await create('no answer', { repositorySettings: false })
  await startPod(three.id, { startedAt: new Date(Date.now() - 10 * 60000).toISOString() })
  check((await api('GET', '/sessions/' + three.id)).repositorySettingsUnanswered === true, 'a start without an answer is told apart after a while')
  await open(three.id)
  await page.locator('[data-session-problems] button').first().click()
  check((await page.locator(note).innerText()).includes('did not confirm that they were left out'), 'and the page says so')

  const parent = await create('starts others', { repositorySettings: true }), elsewhere = 'https://elsewhere.example.com/x/y'
  await startPod(parent.id, {})
  const same = await spawnChild(parent.id, 'https://GIT.example.com/team/shop')
  check((await startPod(same.id, {})).setting === '1' && !same.repositorySettingsReason, 'a child on the parent\'s repository starts as the parent does')
  const other = await spawnChild(parent.id, elsewhere), otherPod = await startPod(other.id, { answer: leftOut })
  check(otherPod.setting === '0' && other.repositorySettings === false, 'a child on another repository starts without the settings', otherPod.setting)
  check(/has not allowed them for elsewhere\.example\.com\/x\/y/.test(other.repositorySettingsReason), 'and the agent is told why', String(other.repositorySettingsReason))
  await open(other.id)
  await page.getByRole('button', { name: /^Session actions/ }).click()
  await page.screenshot({ path: OUT + '/hub-child.png' })
  await page.locator(button).click(); await page.locator(button).click()
  await page.getByRole('button', { name: 'Restart anyway' }).click()
  check((await startPod(other.id, { notUid: otherPod.uid })).setting === '1', 'the owner uses them from the child\'s page')
  const next = await spawnChild(parent.id, elsewhere + '.git')
  check((await startPod(next.id, {})).setting === '1' && !next.repositorySettingsReason, 'and the next child on that repository has them')
  const without = await spawnChild(parent.id, elsewhere, { repositorySettings: false })
  check((await startPod(without.id, {})).setting === '0' && without.repositorySettings === false && !without.repositorySettingsReason, 'an agent can leave them out itself')
  const strict = await create('leaves them out', { repositorySettings: false })
  await startPod(strict.id, { answer: leftOut })
  const below = await spawnChild(strict.id, repo)
  check((await startPod(below.id, {})).setting === '0' && /session that started this one leaves them out/.test(below.repositorySettingsReason), 'a parent without them says so to its agent', String(below.repositorySettingsReason))

  // The administrator's default, set on the page. The person's choices above stay and come first.
  const fresh = 'https://elsewhere.example.com/new/one', setDefault = async value => {
    await page.goto('http://127.0.0.1:5173/settings/session-defaults')
    await page.locator('[data-repository-settings-default]').selectOption(value)
    await until('the default to be stored', async () => (await api('GET', '/session-defaults')).repositorySettings === value)
  }
  const old = await create('from before', { repos: [{ url: fresh }] })
  await startPod(old.id, {})
  await setDefault('OffUnlessChosen')
  for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
    // The size of a target depends on the pointer, so the phone needs a touch screen and not only its width.
    const view = await browser.newPage({ viewport: { width, height: 900 }, colorScheme, hasTouch: width === 390, isMobile: width === 390 })
    await view.goto('http://127.0.0.1:5173/settings/session-defaults')
    const size = await view.locator('[data-repository-settings-default]').boundingBox()
    check(size.height >= (width === 390 ? 44 : 24) && await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `the setting fits at ${width} ${colorScheme}`, JSON.stringify(size))
    await view.screenshot({ path: `${OUT}/default-${width}-${colorScheme}.png` })
    await view.close()
  }
  const silent = await create('nobody chose', { repos: [{ url: fresh }] })
  check((await startPod(silent.id, {})).setting === '0' && silent.repositorySettings === false && /unless somebody chooses/.test(silent.repositorySettingsReason), 'a request without the field starts without them, and says why', JSON.stringify(silent.repositorySettingsReason))
  const chosen = await create('somebody chose', { repos: [{ url: fresh }], repositorySettings: true })
  check((await startPod(chosen.id, {})).setting === '1', 'a request that asks for them gets them')
  check((await api('GET', '/sessions/' + old.id)).repositorySettings == null && !(await api('GET', '/sessions/' + old.id)).repositorySettingsPendingRestart, 'a session from before does not change')
  const inherits = await spawnChild(parent.id, repo)
  check((await startPod(inherits.id, {})).setting === '1' && inherits.repositorySettings === true, 'a child follows its parent and not the default')
  await setDefault('AsToday')
  check((await startPod((await create('as before', { repos: [{ url: fresh }] })).id, {})).setting === '1', 'and back again')
} catch (error) { check(false, String(error.message).split('\n')[0]); await page.screenshot({ path: OUT + '/hub-error.png' }).catch(() => {}) }
await browser.close()
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
