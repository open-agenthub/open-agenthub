// See README.md. The real page in Chromium on the real backend: look around, search, compare, restore, come back.
import { openBrowser, serveFrontend } from './browser.mjs'
import { startBackend } from './backend.mjs'
const { call, sql, stop, me } = await startBackend('flow.mjs')
let failed = 0, stopFrontend = () => {}, browser
const say = (ok, text) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + text) }
try {
  const shop = (await call('POST', '/projects', { name: 'Web shop' })).body.id, gone = (await call('POST', '/projects', { name: 'Old project' })).body.id
  const save = (name, more) => call('POST', '/skills', { name, description: 'About ' + name, content: '# ' + name, ...more }).then(r => r.body)
  const checkout = await save('checkout-double-invoice', { projectId: shop, content: '# Guide\n\nFirst text.\n<img src=x onerror="window.__ran=1">\n', files: [{ path: 'run.sh', content: 'echo one\n' }] })
  await call('PUT', '/skills/' + checkout.id, { name: checkout.name, description: checkout.description, content: '# Guide\n\nSecond text.\n', comment: 'Shorter', files: [{ path: 'run.sh', content: 'echo two\n' }] })
  await save('left-behind', { projectId: gone })
  for (let i = 0; i < 70; i++) await save('bulk-' + String(i).padStart(2, '0'))
  sql(`INSERT INTO sessions (id, owner, title, agent_session_id, callback_token, mode, status, project_id) VALUES ('s1', '${me}', 'Two invoices', 'a', 't', 'Interactive', 'Paused', '${shop}');
    UPDATE skill_versions SET created_by = 'session:s1' WHERE skill_id = '${checkout.id}' AND version = 2; DELETE FROM projects WHERE id = '${gone}'`)

  stopFrontend = await serveFrontend(); browser = await openBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(8000)
  const errors = []; page.on('pageerror', e => errors.push(e.message))
  const text = async selector => (await page.locator(selector).first().innerText()).replace(/\s+/g, ' ')
  await page.goto('http://127.0.0.1:5173/sessions')
  await page.locator('[data-nav="skills"]').click()
  await page.locator('[data-skills-all]').waitFor()
  say(page.url().endsWith('/skills') && /72 skills/.test(await text('[data-skills-all] h3')), 'the sidebar opens every library: ' + await text('[data-skills-all] h3'))
  say(/From a deleted project/.test(await text('.libraries')), 'the skill of a deleted project can be found')
  await page.locator('[data-skills-more]').focus(); await page.keyboard.press('Enter'); await page.waitForFunction(() => document.querySelectorAll('[data-skills-all] .skill-row').length === 72)
  await page.waitForTimeout(150); say(await page.evaluate(() => document.activeElement === document.querySelectorAll('[data-skills-all] .skill-row')[50]), 'the second page completes the list, and the focus is on its first skill')

  for (const words of ['double invoice', 'Second text', 'checkout-double-invoice']) {
    await page.locator('[data-skills-search]').fill(words)
    await page.locator('[data-skills-hits] h3', { hasText: words }).waitFor()
    say(await page.locator('[data-skills-hits] .skill-row').count() === 1, `“${words}” finds the one skill, ${await text('[data-skills-hits] [data-skill-library]')}`)
  }
  const row = page.locator(`[data-skills-hits] [data-skill="${checkout.id}"]`)
  await row.focus(); await page.keyboard.press('Enter')
  await page.locator('[data-skill-text]').waitFor()
  say(page.url().endsWith('/skills/' + checkout.id) && /by the session “Two invoices”/.test(await text('[data-skill-reader]')), 'the keyboard opens it, and it names the session')
  await page.locator('[data-skill-changes]').click(); await page.locator('[data-skill-change]').nth(1).waitFor()
  const changes = (await page.locator('[data-skill-change]').allInnerTexts()).join('\n')
  say(/First text/.test(changes) && /Second text/.test(changes) && /echo one/.test(changes) && /echo two/.test(changes) && /Shorter/.test(await text('[data-skill-why]')), 'guide and file are compared, with the reason')

  // By keyboard only, as far as the question: the focus must be where the next key is needed.
  const on = name => page.evaluate(name => document.activeElement.hasAttribute(name), name), steps = []
  await page.locator('[data-skill-version="1"]').click(); await page.locator('[data-skill-restore]').focus()
  await page.keyboard.press('Enter'); await page.waitForTimeout(100); steps.push(await on('data-skill-restore-no'))
  await page.keyboard.press('Escape'); await page.waitForTimeout(100); steps.push(await on('data-skill-restore'))
  await page.keyboard.press('Enter'); await page.waitForTimeout(100); await page.keyboard.press('Enter'); await page.waitForTimeout(100); steps.push(await on('data-skill-restore'))
  await page.keyboard.press('Enter'); await page.waitForTimeout(100); await page.keyboard.press('Tab'); steps.push(await on('data-skill-restore-yes'))
  say(steps.every(Boolean), 'Restore by keyboard: Cancel has the focus, Escape and Cancel return it, Tab reaches Restore ' + steps)
  // The refusal of the hub when an agent saves at the same moment, sent late; meanwhile the other tab is opened.
  await page.route('**/restore', async route => { await new Promise(ok => setTimeout(ok, 600)); await route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"The skill changed concurrently — retry the save."}' }) }, { times: 1 })
  await page.keyboard.press('Enter'); await page.waitForTimeout(100)
  const blocked = await page.locator('[data-skill-version="2"]').isDisabled()
  await page.locator('[data-skill-read]').click(); await page.locator('[data-skill-restore-error]').waitFor()
  say(blocked && /Version 1 was not restored\. .*changed concurrently/.test(await text('[data-skill-restore-error]')), 'a refused restore is told, also on the other tab: ' + await text('[data-skill-restore-error]'))
  // The hub does it, but its answer is lost on the way.
  const again = async () => { await page.locator('[data-skill-changes]').click(); await page.locator('[data-skill-version="1"]').click(); await page.locator('[data-skill-restore]').click(); await page.locator('[data-skill-restore-yes]').click() }
  await page.route('**/restore', async route => { await route.fetch(); await route.abort() }, { times: 1 })
  await again(); await page.locator('[data-skill-restore-error]', { hasText: 'not known' }).waitFor(); await page.locator('[data-skill-version="3"]').waitFor()
  say(true, 'after a lost answer: ' + await text('[data-skill-restore-error]') + ' The list shows version 3.')
  await again()
  await page.locator('[data-skill-version="4"]').waitFor()
  const stored = (await call('GET', '/skills/' + checkout.id)).body
  say(stored.version === 4 && /First text/.test(stored.content) && stored.files[0].content === 'echo one\n', 'restoring made version 4 with text and file of version 1')
  await page.waitForTimeout(300); say(await on('data-skill-version'), 'after restoring, the focus is on the new version: ' + await text('[data-skill-restore-done]'))
  say(/Restored version 1/.test(await text('[data-skill-why]')), 'the new version says what it is')
  await page.locator('[data-skill-read]').click()
  say(/<img src=x/.test(await text('[data-skill-text]')) && !await page.evaluate(() => window.__ran) && await page.locator('[data-skill-text] img').count() === 0, 'markup in the guide stays text')

  await page.goBack(); await row.waitFor()
  say(page.url().endsWith('/skills') && await page.locator('[data-skills-search]').inputValue() === 'checkout-double-invoice', 'the back button returns to the same search')
  await page.goForward(); await page.locator('[data-skill-text]').waitFor(); await page.reload(); await page.locator('[data-skill-text]').waitFor()
  say(page.url().endsWith('/skills/' + checkout.id), 'a reload stays on the skill')

  await page.goto('http://127.0.0.1:5173/skills?session=s1'); await page.locator('[data-skills-session]').waitFor()
  say(/can use 71 skills and saved 1 itself/.test(await text('[data-skills-session]')), 'the session: ' + await text('[data-skills-session] span'))
  say((await page.locator('[data-skills-saved] .skill-row').count()) === 1, 'what it saved stands first')
  await page.locator('[data-nav="usage"]').click(); await page.locator('[data-nav="skills"]').click(); await page.locator('[data-skills-recent]').waitFor()
  say(page.url().endsWith('/skills'), 'the sidebar always leads to the whole list')
  await page.locator('[data-skills-add]').click(); await page.locator('[data-skill-add]').waitFor()
  say(page.url().endsWith('/settings/skills') && await page.locator('[data-skill-form]').count() === 0, '“Add a skill” leads to the settings')
  await page.goto('http://127.0.0.1:5173/skills/' + checkout.id); await page.locator('[data-skill-settings]').click(); await page.locator('[data-skill-form]').waitFor()
  say(await page.locator('[data-skill-name]').inputValue() === checkout.name, '“Edit in Settings” opens the form of this skill')
  say(!errors.length, 'no page errors ' + errors.join(' | '))
} catch (e) { say(false, String(e.stack || e)) } finally { await browser?.close(); stopFrontend(); stop() }
console.log(failed ? failed + ' failed' : 'ALL PASS'); process.exit(failed ? 1 : 0)
