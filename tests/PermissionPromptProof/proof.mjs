// The approval card in Chromium against the real Claude Code (#835). All scenarios run at once,
// each with its own session. usage: RIG_HOME=<dir, see README> node proof.mjs <branch|base|old-pod> [scenario,…]
// old-pod: the branch's web app with a pod still on the base runtime, which relays no details.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { call, startSession } from './pod.mjs'
const require = createRequire(import.meta.url)
const R = path.dirname(new URL(import.meta.url).pathname)
const { chromium } = require(path.resolve(R, '../../browser-runtime/node_modules/playwright-core'))
const H = process.env.RIG_HOME
const side = process.argv[2] || 'branch'
const cache = path.join(process.env.HOME, '.cache/ms-playwright')
const executablePath = path.join(cache, fs.readdirSync(cache).find(d => d.startsWith('chromium_headless_shell')), 'chrome-headless-shell-linux64/chrome-headless-shell')
const shots = path.join(H, 'shots'); fs.mkdirSync(shots, { recursive: true })
const long = { command: Array.from({ length: 60 }, (_, i) => `echo "step ${i + 1} of the release check"`).join('\n'), description: 'Run the release check' }
const short = { command: 'npm test -- --run \\\n  src/lib\ngit status --short', description: 'Run the tests' }
// Commands that print what the CLI itself draws around them, from the recorded screens.
const content = JSON.parse(fs.readFileSync(path.resolve(R, '../../frontend/src/lib/cli-approval-content-screens.json'), 'utf8')).calls
const like = command => ({ scenario: 'hub-away', input: { command, description: 'Print words' } })
const SCENARIOS = { 'hook-rows': like(content.hookRows), 'rule-rows': like(content.ruleRows),
  'values': { scenario: 'hub-request', input: { ...short, timeout: 600000, run_in_background: true } }, 'hub-away': {}, 'short': { scenario: 'hub-away', input: short }, 'project-hook': {}, 'hub-blip': {}, 'hub-request': {}, 'long': { scenario: 'hub-away', input: long }, 'subagent': { input: long }, 'phone-cancel': { scenario: 'hub-away', input: long } }
const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
const failures = []

async function run(name, { scenario = name, input = call }) {
  const t0 = Date.now(), out = { name }
  const check = (what, ok) => { (out.checks ||= {})[what] = Boolean(ok); if (!ok) failures.push(`${name}: ${what}`) }
  const s = await startSession({ runtime: path.join(H, side === 'branch' ? 'rt-branch' : 'rt-base'), dist: path.join(H, side === 'base' ? 'dist-base' : 'dist'), scenario, input, dir: path.join(H, 'runs', `${side}-${name}`) })
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', hasTouch: true })).newPage()
  page.on('pageerror', e => failures.push(`${name}: pageerror ${e.message}`))
  await page.addInitScript(() => localStorage.setItem('agenthub.preferredUi', 'workspace'))
  const card = page.locator(scenario === 'hub-request' ? '[data-approval]' : '[data-cli-menu]')
  try {
    // The agent's socket opens some seconds after the hub's; the page reconnects by itself.
    await page.goto(s.url)
    const field = page.locator('[data-workspace-composer] textarea')
    await page.waitForFunction(() => { const f = document.querySelector('[data-workspace-composer] textarea'); return f && !f.disabled }, null, { timeout: 40000 })
    await page.waitForTimeout(3000)
    await field.fill('Read the release files'); await field.press('Enter')
    const sent = Date.now()
    if (scenario === 'hub-blip') {
      const end = Date.now() + 25000
      while (!s.log.toolResults.length && Date.now() < end && !await card.count()) await page.waitForTimeout(100)
      out.requests = s.log.permission.length; out.askedPerson = await card.count()
      check('auto-approve answered', s.log.toolResults.length && !out.askedPerson)
      return out
    }
    if (scenario === 'subagent') {
      // The CLI shows the end of the command only, and it is not provably the relayed one.
      await card.waitFor({ timeout: 30000 }); await page.waitForTimeout(1000)
      check('starting the subagent is asked first', /Agent\(Check\)/.test(await card.innerText()))
      await page.locator('[data-cli-option="1"]').click(); await page.waitForTimeout(800)
      for (const who of ['subagent', 'main thread after it']) {
        await card.waitFor({ timeout: 30000 }); await page.waitForTimeout(1500)
        const text = await card.innerText(); (out.cards ||= []).push(text)
        check(`${who}: terminal lines only`, /In the agent terminal/.test(text) && text.includes('step 60 of') && !text.includes('"step 1 of'))
        await page.locator('[data-cli-option="1"]').click(); await page.waitForTimeout(800)
      }
      return out
    }
    if (name === 'phone-cancel') {
      await page.setViewportSize({ width: 390, height: 844 }); await card.waitFor({ timeout: 30000 }); await page.waitForTimeout(800)
      await page.locator('[data-cli-page-up]').tap(); await page.locator('[data-cli-back]').waitFor({ timeout: 5000 })
      await page.locator('[data-cli-cancel]').tap(); await page.waitForTimeout(3000)
      check('Cancel by touch while paged refuses it', !await card.count() && !s.log.toolResults.some(r => /step 1 of/.test(r)))
      out.activity = await page.locator('[data-workspace-activity]').innerText({ timeout: 500 }).catch(() => '')
      check('nothing waits any more', !/approval|answer/i.test(out.activity))
      await page.screenshot({ path: path.join(shots, '835-branch-phone-cancel.png') })
      return out
    }
    await card.waitFor({ timeout: 30000 }); out.askedAfterMs = Date.now() - sent; await page.waitForTimeout(1000)
    out.card = await card.innerText()
    const command = page.locator('[data-approval-command]')
    if (side === 'branch') {
      if (name === 'values') check('every value of the call', (await page.locator('[data-approval-value]').allInnerTexts()).join().replace(/\s+/g, ' ') === 'timeout 600000,run_in_background true')
      if (name === 'rule-rows') {
        // Longer than the 80 columns by 24 rows: its end, marked, from the CLI's own rows and not from the ones it prints.
        check('says that it is only the end', /In the agent terminal, \d+ more lines above/.test(out.card))
        check('all rows on the screen', /echo middle[\s\S]*Bash command\necho last[\s\S]*1\. Yes/.test(await command.textContent()))
      } else if (name !== 'long') {
        // The dialogs run in 80 columns, where the CLI wraps this command: its own rows, nothing missing.
        const shown = await command.textContent()
        if (['short', 'hub-request', 'values'].includes(name)) check('whole command', shown === input.command)
        else check('all of it, as the terminal shows it', shown.replace(/\s/g, '').includes(input.command.replace(/\s/g, '')) && /In the agent terminal:/.test(out.card))
        check('description', out.card.includes(input.description))
        check('the runtime says the call is complete', !await page.locator('[data-approval-partial]').count())
      } else {
        check('terminal lines only', /In the agent terminal, \d+ more lines above/.test(out.card) && !/"step 1 of/.test(out.card))
        check('says that it is only the end', /Read all of it \(Page Up\) before you allow it/.test(out.card))
      }
      if (scenario === 'hub-away') check('asked within 12 s', out.askedAfterMs < 12000)
      if (scenario === 'hub-away') check('reason: hub away', /Open AgentHub could not be reached/.test(out.card))
      if (scenario === 'project-hook') check('reason: a hook', /A hook in this session's agent settings.*second look/.test(out.card))
    }
    if (side === 'old-pod') {
      check('terminal excerpt', (name === 'long' || /Bash command/.test(out.card)) && out.card.includes(input.command.trim().split('\n').at(-1)))
      check('reason', /Open AgentHub gave the agent no answer/.test(out.card))
      if (name === 'long') check('says what is missing', /In the agent terminal, \d+ more lines above/.test(out.card))
    }
    out.layout = {}
    for (const [width, height] of [[1440, 900], [390, 844], [390, 667]]) for (const colorScheme of ['dark', 'light']) {
      await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme }); await page.waitForTimeout(500)
      await page.screenshot({ path: path.join(shots, `835-${side}-${name}-${width}${height === 667 ? 'x667' : ''}-${colorScheme}.png`) })
      if (colorScheme === 'dark') continue
      const m = await card.evaluate(el => {
        // What a finger or pointer reaches: near all four corners, the button itself is on top. A parent
        // that cuts or covers it is seen by this, comparing rectangles with the card is not enough.
        const reached = (b, r) => [[4, 4], [r.width - 4, 4], [4, r.height - 4], [r.width - 4, r.height - 4]].every(([x, y]) => b.contains(document.elementFromPoint(r.left + x, r.top + y)))
        const clip = el.getBoundingClientRect()
        // Text blocks that run into the next one: a shrunk box lets its content out below.
        const blocks = [...el.querySelectorAll('.approval-details > *, .cli-menu-title, .perm-actions, .cli-menu-options')].map(b => {
          // What the scrolling box around it lets out.
          const r = b.getBoundingClientRect(), box = b.closest('.approval-details')?.getBoundingClientRect() || r
          return { top: Math.max(r.top, box.top), bottom: Math.min(r.bottom, box.bottom), left: r.left, right: r.right }
        }).filter(r => r.bottom > r.top).sort((a, b) => a.top - b.top)
        const overlap = blocks.some((r, i) => i && r.top < blocks[i - 1].bottom - 1 && r.left < blocks[i - 1].right - 1 && r.right > blocks[i - 1].left + 1)
        const buttons = [...el.querySelectorAll('button')].map(b => ({ text: b.innerText.trim().replace(/\s+/g, ' ').slice(0, 20), r: b.getBoundingClientRect(), visible: reached(b, b.getBoundingClientRect()) }))
        return { overflowX: document.documentElement.scrollWidth > innerWidth, overlap, cardHeight: Math.round(clip.height),
          buttons: buttons.map(({ text, r, visible }) => ({ text, w: Math.round(r.width), h: Math.round(r.height), visible })) }
      })
      out.layout[`${width}x${height}`] = m
      if (side !== 'base') {
        check(`${width}x${height}: choices reachable without scrolling`, m.buttons.every(b => b.visible))
        check(`${width}x${height}: nothing overlaps`, !m.overlap)
        check(`${width}: no sideways scroll`, !m.overflowX)
        check(`${width}x${height}: command box usable`, await command.evaluate(b => b.clientHeight >= 40))
        check(`${width}: target size`, m.buttons.every(b => Math.min(b.w, b.h) >= (width < 760 ? 44 : 24)))
      }
    }
    if (side === 'branch' && name === 'long') {
      // On a phone, by touch and without the terminal: page to the first line, down again, to the answers.
      const text = async () => (await command.textContent()) || ''
      const tap = async what => { await page.locator(what).tap(); await page.waitForTimeout(500) }
      for (const height of [844, 667]) {
        await page.setViewportSize({ width: 390, height }); await page.waitForTimeout(500)
        let first = false
        for (let i = 0; i < 10 && !first; i++) { await tap('[data-cli-page-up]'); first = /^echo "step 1 of/m.test(await text()) }
        check(`phone ${height}: Page Up reaches the first line in the card`, first)
        await page.screenshot({ path: path.join(shots, `835-branch-long-paged-390x${height}.png`) })
        check(`phone ${height}: every button can be tapped while paged`, await card.evaluate(el => [...el.querySelectorAll('button')].length === 5 && [...el.querySelectorAll('button')].every(b => { const r = b.getBoundingClientRect(); return Math.min(r.width, r.height) >= 44 && b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) })))
        const before = await text(); await tap('[data-cli-page-down]')
        check(`phone ${height}: Page Down moves on`, await text() !== before)
        if (await page.locator('[data-cli-back]').count()) await tap('[data-cli-back]')
        check(`phone ${height}: answers are back`, await page.locator('[data-cli-option="2"]').isVisible())
      }
      // The advice on the card has to work: open the terminal, Page Up, and the first line is there.
      await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(500)
      await page.locator('[data-cli-open-terminal]').click(); await page.waitForTimeout(800)
      const rows = page.locator('.xterm-rows:visible')
      await page.locator('.xterm:visible').click()
      let first = false
      for (let i = 0; i < 8 && !first; i++) { await page.keyboard.press('PageUp'); await page.waitForTimeout(300); first = /"step 1 of/.test((await rows.innerText()).replace(/\u00a0/g, ' ')) }
      check('Page Up shows the first line', first)
      await page.screenshot({ path: path.join(shots, '835-branch-long-page-up.png') })
      // The card stays: the request can be refused, and one click brings the answers back.
      check('scrolled: can be refused', await page.locator('[data-cli-cancel]').isVisible())
      await field.fill('not an answer'); await field.press('Enter'); await page.waitForTimeout(600)
      check('scrolled: composer keeps the draft', await field.inputValue() === 'not an answer' && await page.locator('[data-cli-cancel]').isVisible())
      await field.fill('')
      await page.locator('[data-cli-back]').click()
      check('answers are back', await page.locator('[data-cli-option="2"]').waitFor({ timeout: 5000 }).then(() => true, () => false))
      await page.locator('.tabs button').first().click(); await page.waitForTimeout(500)
    }
    if (side === 'branch') { await page.keyboard.press('Tab'); await command.focus(); check('focus is visible', await command.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none')) }
    await page.locator(scenario === 'hub-request' ? '[data-approval] button.primary' : '[data-cli-option="1"]').click()
    const end = Date.now() + 15000
    while (!s.log.toolResults.length && Date.now() < end) await page.waitForTimeout(100)
    check('allowed from the card', s.log.toolResults.length)
    await page.waitForTimeout(1500); check('card gone', !await card.count())
  } catch (error) { failures.push(`${name}: ${error.message.split('\n')[0]}`); await page.screenshot({ path: path.join(shots, `835-${side}-${name}-error.png`) }).catch(() => {}) }
  finally { out.seconds = Math.round((Date.now() - t0) / 1000); await s.close(); await page.close() }
  return out
}
const only = process.argv[3]?.split(',')
const results = await Promise.all(Object.entries(SCENARIOS).filter(([name]) => !only || only.includes(name)).map(([name, options]) => run(name, options)))
fs.writeFileSync(path.join(H, `result-${side}.json`), JSON.stringify(results, null, 1))
for (const r of results) console.log(r.name, r.seconds + ' s', JSON.stringify(r.checks), r.requests ? `requests ${r.requests}, asked the person ${r.askedPerson}` : `asked after ${r.askedAfterMs} ms`)
console.log(failures.length ? 'FAILED\n' + failures.join('\n') : 'ALL CHECKS PASSED')
await browser.close(); process.exit(failures.length ? 1 : 0)
