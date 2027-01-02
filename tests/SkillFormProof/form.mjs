// See README.md.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const { HUB, PAGE, OUT, CHROMIUM, PLAYWRIGHT, KUBECTL, ADMIN_KUBECONFIG } = process.env
const { chromium } = createRequire(path.join(path.resolve(PLAYWRIGHT), 'x.js'))('playwright-core')
let failed = 0
const check = (ok, what, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok || !detail ? '' : ' — ' + detail}`) }
async function request(url, method = 'GET', body, headers = {}) {
  const response = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const api = async (method, route, body) => { const answer = await request(HUB + '/api' + route, method, body); if (answer.status >= 300) throw new Error(`${method} ${route}: ${answer.status} ${JSON.stringify(answer.body)}`); return answer.body }
const file = (name, content) => ({ path: name, content })

const tag = Date.now().toString(36), name = 'proof-' + tag
const session = await api('POST', '/sessions', { title: 'skill proof', mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey' })
let env
for (let i = 0; i < 60 && !env; i++) try {
  const pod = JSON.parse(execFileSync(KUBECTL, ['--kubeconfig', ADMIN_KUBECONFIG, '-n', 'agenthub-sessions', 'get', 'pod', 'session-' + session.id, '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  env = Object.fromEntries(pod.spec.containers.find(c => c.name === 'agent').env.map(e => [e.name, e.value]))
} catch { await new Promise(resolve => setTimeout(resolve, 500)) }
const saveAsSession = (skill, baseVersion, content, files) => request(`${HUB}/internal/sessions/${session.id}/skills/import`, 'POST',
  { skills: [{ name: skill.name, content, files, baseVersion, baseId: skill.id }] }, { 'X-Agent-Token': env.AGENTHUB_CALLBACK_TOKEN })

const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
const tab = async (from = context) => { const page = await from.newPage(); page.setDefaultTimeout(10000); page.on('dialog', dialog => dialog.accept()); await page.goto(PAGE + '/settings/skills'); return page }
const row = (page, skill) => page.locator('[data-skill-row]', { hasText: skill })
const edit = async (page, skill, text) => { await page.reload(); await row(page, skill).locator('[data-skill-edit]').click(); await page.locator('[data-skill-content]').fill(text) }
const save = page => page.locator('[data-skill-save]').click()
const typed = page => page.locator('[data-skill-content]').inputValue()
const head = async id => { const s = await api('GET', '/skills/' + id); return { version: s.version, content: s.content, files: s.files.map(f => f.path).sort().join() } }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const created = []
try {
  const skill = await api('POST', '/skills', { name, description: 'Checks a release', content: '# first', files: [file('old.sh', '1'), file('check.sh', '1')] }); created.push(skill.id)
  const one = await tab(), two = await tab()

  await edit(one, name, '# mine'); await edit(two, name, '# from the other tab'); await save(two); await two.locator('[data-skill-form]').waitFor({ state: 'detached' })
  await save(one); await one.locator('[data-skill-conflict]').waitFor()
  check(same(await head(skill.id), { version: 2, content: '# from the other tab', files: 'check.sh,old.sh' }), 'the second tab is not overwritten', JSON.stringify(await head(skill.id)))
  check(await typed(one) === '# mine' && await one.locator('[data-skill-saved-content]').innerText() === '# from the other tab', 'both texts are shown')
  await one.locator('[data-skill-keep]').click()
  check((await head(skill.id)).version === 2, '"Keep my text" saves nothing by itself')

  // One more save before the person presses Save: this time a session, with other files.
  const imported = await saveAsSession(skill, 2, '# from a session', [file('check.sh', '2'), file('new.sh', '1')])
  check(imported.status === 200 && (await head(skill.id)).version === 3, 'a session saves version 3', JSON.stringify(imported))
  await save(one); await one.locator('[data-skill-conflict]', { hasText: 'Version 3' }).waitFor()
  const said = await one.locator('[data-skill-conflict]').innerText()
  check(['new.sh was added', 'check.sh was changed', 'old.sh was removed', 'session'].every(part => said.includes(part)), 'the notice names who and which files', said)
  await one.locator('[data-skill-keep]').click(); await save(one); await one.locator('[data-skill-form]').waitFor({ state: 'detached' })
  check(same(await head(skill.id), { version: 4, content: '# mine', files: 'check.sh,new.sh' }), 'kept text is version 4, with the files of version 3', JSON.stringify(await head(skill.id)))

  await edit(one, name, '# mine again'); await two.reload(); await row(two, name).locator('[data-skill-history-toggle]').click()
  await two.locator('[data-skill-history-row]', { hasText: 'v1' }).locator('[data-skill-version-restore]').click()
  for (let i = 0; i < 40 && (await head(skill.id)).version < 5; i++) await two.waitForTimeout(250)
  await save(one); await one.locator('[data-skill-conflict]', { hasText: 'Restored version 1.' }).waitFor()
  await one.locator('[data-skill-take]').click()
  check(await typed(one) === '# first' && (await head(skill.id)).version === 5, 'a restore in the other tab is shown, and can be taken over')

  const old = await request(`${HUB}/api/skills/${skill.id}`, 'PUT', { name, content: '# from a script' })
  check(old.status === 200 && old.body.version === 6, 'a request without a version saves as before', JSON.stringify(old))
  const late = await request(`${HUB}/api/skills/${skill.id}`, 'PUT', { name, content: '# late', baseVersion: 5 })
  check(late.status === 409 && late.body.code === 'skill_changed' && !JSON.stringify(late.body).includes('script'), 'the refusal carries no content', JSON.stringify(late))

  // A project skill that is deleted in the other tab.
  const project = await api('POST', '/projects', { name: 'Proof ' + tag }), inProject = 'project-' + tag
  const second = await api('POST', '/skills', { name: inProject, content: '# first', projectId: project.id, files: [file('deploy.sh', '1')] })
  await edit(one, inProject, '# mine, in the project'); await two.reload(); await row(two, inProject).locator('[data-skill-delete]').click(); await row(two, inProject).waitFor({ state: 'detached' })
  await save(one); await one.locator('[data-skill-gone]').waitFor()
  check(await typed(one) === '# mine, in the project', 'the text of a deleted skill stays')
  await one.locator('[data-skill-as-new]').click(); await save(one); await one.locator('[data-skill-form]').waitFor({ state: 'detached' })
  const again = (await api('GET', '/skills')).find(s => s.name === inProject); created.push(again.id)
  check(again.id !== second.id && again.projectId === project.id && same(await head(again.id), { version: 1, content: '# mine, in the project', files: 'deploy.sh' }), 'it becomes a new skill of the same project, with its files', JSON.stringify(again))

  const long = '---\nname: release-check\ndescription: Checks a release before it goes out.\n---\n\n1. Read the change list.\n2. Run the checks in `check.sh`.\n'
  for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
    const phone = width === 390, view = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme, hasTouch: phone, isMobile: phone }), page = await tab(view), at = (await head(skill.id)).version
    await edit(page, name, long + '3. Ask a second person.\n'); await page.screenshot({ path: `${OUT}/form-${width}-${colorScheme}.png` })
    await saveAsSession(skill, at, long + `3. Write the release notes (${width} ${colorScheme}).\n`, [file('check.sh', width + colorScheme)])
    await save(page); await page.locator('[data-skill-conflict]').waitFor(); await page.waitForTimeout(400)
    const keep = await page.locator('[data-skill-keep]').boundingBox(), sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    check(keep.height >= (phone ? 44 : 24) && keep.y >= 0 && keep.y + keep.height <= 1000 && sideways <= 0, `the choices are in view at ${width} ${colorScheme}`, JSON.stringify({ keep, sideways }))
    await page.screenshot({ path: `${OUT}/conflict-${width}-${colorScheme}.png` }); await view.close()
  }
} catch (error) { check(false, 'ran to the end', error.stack) }
finally {
  await browser.close()
  for (const id of created) await api('DELETE', '/skills/' + id).catch(() => {})
  await api('DELETE', '/sessions/' + session.id).catch(() => {})
}
console.log(failed ? `${failed} failed` : 'ALL PASS')
process.exit(failed ? 1 : 0)
