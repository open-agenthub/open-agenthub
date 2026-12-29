// The terminal in the chat's place (#826), with a live agent: it takes the session's whole area at every
// width, the agent's PTY gets that size, and switching keeps the connection, the draft, the reading
// position and the focus. A waiting agent is marked on Chat, and Files still opens beside the chat.
// Run: UI=https://<host> ID=<session with a live agent whose tools ask first> OUT=<dir>
//      PTY=<the agent CLI's tty, /dev/pts/N> PLAYWRIGHT_FROM=<file next to node_modules> node terminal-view.mjs
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, ID, OUT, PTY } = process.env
mkdirSync(OUT, { recursive: true })
let failed = 0
const check = (ok, text) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', text) }
const pty = () => { const [rows, cols] = execFileSync('stty', ['-F', PTY, 'size'], { encoding: 'utf8' }).trim().split(' ').map(Number); return { cols, rows } }
const browser = await chromium.launch()
// One after the other: every page resizes the same PTY.
for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [1024, 'light'], [390, 'light'], [390, 'dark']]) {
  const phone = width === 390, say = `${width} ${theme}:`
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  page.on('pageerror', error => check(false, `${say} page error ${error}`))
  let closed = 0, sent = null
  // The keys that reach the CLI or the shell. The terminal's own reports of focus gained and lost are none.
  const frames = []
  page.on('websocket', socket => { const shell = /\/shell\b/.test(socket.url())
    if (!shell && !socket.url().includes('/terminal')) return
    if (!shell) socket.on('close', () => closed++)
    socket.on('framesent', f => { try { const m = JSON.parse(f.payload); if (m.type === 'resize') { if (!shell) sent = m } else if (m.type === 'input' && !/^\x1b\[[IO]$/.test(m.data)) frames.push(m.data) } catch { /* input */ } }) })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  await page.goto(`${UI}/s/${ID}`)
  await page.waitForSelector('[data-workspace-composer] textarea:not([disabled])')
  await page.waitForTimeout(1200)
  closed = 0
  const button = name => page.locator(`nav.tabs [data-view="${name}"]`)
  const look = () => page.evaluate(() => {
    const box = s => { const e = document.querySelector(s); return e?.getClientRects().length ? Math.round(e.getBoundingClientRect().width) : 0 }
    const screen = document.querySelector('.terminal-companion .xterm-screen')?.getBoundingClientRect(), host = document.querySelector('.terminal-companion .pane')?.getBoundingClientRect()
    return { area: box('[data-session-split]'), pane: box('[data-session-pane]'), chat: box('.chat-side'), seam: box('.split-seam'), room: screen && host ? [Math.round(host.right - screen.right), Math.round(host.bottom - screen.bottom)] : null,
      sideways: document.scrollingElement.scrollWidth > innerWidth }
  })
  const at = () => page.evaluate(() => { const e = document.activeElement; return e.dataset.view || (e.hasAttribute('data-session-pane') ? 'pane' : e === document.body ? 'body' : e.tagName) })
  const reading = () => page.locator('.conversation-scroll').evaluate(e => ({ top: Math.round(e.scrollTop), below: Math.round(e.scrollHeight - e.scrollTop - e.clientHeight), over: e.scrollHeight - e.clientHeight }))
  const draft = page.locator('[data-workspace-composer] textarea')

  // There and back with the pointer.
  await draft.fill('A draft')
  const before = await reading()
  await button('terminal').click()
  await page.waitForTimeout(700)
  const open = await look(), size = pty()
  check(open.pane === open.area && !open.chat && !open.seam && !open.sideways, `${say} the terminal has the whole area ${JSON.stringify(open)}`)
  check(sent && size.cols === sent.cols && size.rows === sent.rows && open.room.every(px => px >= 0 && px < 45), `${say} the agent's PTY has the pane's size ${size.cols}x${size.rows}, the last column and row are in it ${JSON.stringify(open.room)}`)
  await page.screenshot({ path: `${OUT}/terminal-${width}-${theme}.png` })
  await button('terminal').click()
  await page.waitForTimeout(400)
  const back = await look(), after = await reading()
  check(back.chat === back.area && !back.pane, `${say} Terminal again shows the chat alone`)
  check(await draft.inputValue() === 'A draft', `${say} the draft is still there`)
  check(before.below < 48 ? after.below < 48 : after.top === before.top, `${say} the conversation stands where it was ${JSON.stringify([before, after])}`)
  check(JSON.stringify(pty()) === JSON.stringify(size), `${say} behind the chat the PTY keeps its size`)
  if (before.over > 200) {
    await page.locator('.conversation-scroll').evaluate(e => { e.scrollTop = 60 })
    await page.waitForTimeout(200)
    const up = await reading()
    await button('terminal').click(); await page.waitForTimeout(300); await button('chat').click(); await page.waitForTimeout(300)
    check(Math.abs((await reading()).top - up.top) < 2, `${say} and so it does after scrolling up`)
  }

  // Files keeps the chat beside it where there is room.
  await button('files').click()
  await page.waitForTimeout(400)
  const files = await look()
  check(width === 1440 ? files.pane > 0 && files.chat >= 480 : files.pane === files.area && !files.chat, `${say} Files ${width === 1440 ? 'stands beside the chat' : 'covers it, as before'}`)
  await button('terminal').click()
  await page.waitForTimeout(500)
  check((await look()).pane === open.area && pty().cols === size.cols, `${say} from Files to the terminal: full again, ${pty().cols} columns`)
  await button('chat').click()

  // The keyboard.
  if (!phone) {
    await button('terminal').focus()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    check(await at() === 'pane', `${say} Enter on Terminal puts the focus in the terminal's pane`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    check(await at() === 'terminal' && (await look()).chat > 0, `${say} Escape there leads back to the button and the chat`)
    // From inside the console, where Tab and Escape are the CLI's.
    const hint = page.locator('[data-terminal-leave-hint]'), field = page.locator('.terminal-companion .xterm-helper-textarea').first()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    check(!await hint.isVisible(), `${say} no hint while the console has no focus`)
    for (let i = 0; i < 12 && !await field.evaluate(e => e === document.activeElement); i++) await page.keyboard.press('Tab')
    check(await field.evaluate(e => e === document.activeElement) && await hint.isVisible(), `${say} Tab reaches the console, and the way out shows`)
    check(await field.evaluate(e => document.getElementById(e.getAttribute('aria-describedby'))?.textContent) === 'Press F6 to go to the session controls.', `${say} and is the description of its field`)
    await page.screenshot({ path: `${OUT}/leave-${width}-${theme}.png` })
    const typed = frames.length
    await page.keyboard.press('Tab')
    await page.waitForTimeout(150)
    check(await field.evaluate(e => e === document.activeElement) && frames.length > typed, `${say} Tab stays the CLI's`)
    for (const held of ['Shift', 'Control', 'Alt']) {
      const had = frames.length
      await page.keyboard.press(`${held}+F6`)
      await page.waitForTimeout(150)
      check(await field.evaluate(e => e === document.activeElement) && frames.length > had, `${say} ${held}+F6 stays the CLI's too ${JSON.stringify(frames.slice(had))}`)
    }
    const before = frames.length
    await page.keyboard.press('F6')
    await page.waitForTimeout(300)
    check(await at() === 'terminal' && (await look()).chat === 0 && frames.length === before && !await hint.isVisible(), `${say} F6 leads to the button, the terminal stays open, and the CLI gets nothing ${JSON.stringify(frames.slice(before))}`)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(300)
    check((await look()).chat > 0, `${say} Enter there leads to the chat`)

    // The person's own shell, in the same place.
    await button('terminal').click()
    await page.locator('[data-terminal-tab="shell"]').click()
    const shell = page.locator('.terminal-companion .xterm-helper-textarea:visible, .terminal-companion .pane:visible .xterm-helper-textarea').last()
    await shell.waitFor({ state: 'attached' })
    await page.waitForTimeout(1500)
    await page.locator('[data-terminal-tab="shell"]').focus()
    for (let i = 0; i < 12 && !await shell.evaluate(e => e === document.activeElement); i++) await page.keyboard.press('Tab')
    check(await shell.evaluate(e => e === document.activeElement) && await hint.isVisible(), `${say} Tab reaches "Your shell" as well, and the way out shows`)
    const own = frames.length
    await page.keyboard.press('Shift+F6')
    await page.waitForTimeout(150)
    check(await shell.evaluate(e => e === document.activeElement) && frames.length > own, `${say} Shift+F6 stays the shell's`)
    const got = frames.length
    await page.keyboard.press('F6')
    await page.waitForTimeout(300)
    check(await at() === 'terminal' && (await look()).pane === open.area && frames.length === got, `${say} F6 leads from the shell to the button, and the shell gets nothing`)
    await page.locator('[data-terminal-tab="agent"]').click()
    await button('chat').click()
  } else {
    // A tablet or phone with a keyboard attached: Tab gives it away, a touch takes it back.
    const hint = page.locator('[data-terminal-leave-hint]'), field = page.locator('.terminal-companion .xterm-helper-textarea').first()
    await button('terminal').tap()
    await page.waitForTimeout(300)
    await page.locator('.terminal-companion .xterm-screen').tap()
    await page.waitForTimeout(200)
    check(await field.evaluate(e => e === document.activeElement) && !await hint.isVisible(), `${say} touching the console shows no key hint`)
    await page.keyboard.press('a')
    await page.waitForTimeout(100)
    check(!await hint.isVisible(), `${say} nor does a letter, which an on-screen keyboard has as well`)
    await page.keyboard.press('Backspace')
    await page.keyboard.press('End')
    await page.waitForTimeout(100)
    check(await hint.isVisible(), `${say} the End key does`)
    await page.locator('.terminal-companion .xterm-screen').tap()
    await page.waitForTimeout(200)
    check(!await hint.isVisible(), `${say} and the next touch takes it back`)
    // The row of keys under the terminal: each is a finger's target, up to the edges, and none reaches into the next.
    for (const w of [390, 320]) {
      await page.setViewportSize({ width: w, height: 844 })
      await page.waitForTimeout(400)
      const row = await page.locator('.term-keys').evaluate(e => ({ over: e.scrollWidth - e.clientWidth, keys: [...e.querySelectorAll('button')].filter(b => b.getClientRects().length).map(b => {
        const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
        const hits = (px, py) => { const t = document.elementFromPoint(px, py); return t === b || b.contains(t) }
        const reach = (dx, dy) => { let n = 0; while (n < 60 && hits(x + dx * (n + 1), y + dy * (n + 1))) n++; return n }
        return { key: b.textContent.trim().slice(-6), wide: reach(-1, 0) + reach(1, 0) + 1, high: reach(0, -1) + reach(0, 1) + 1,
          corners: [[-21, -21], [21, -21], [-21, 21], [21, 21]].every(([dx, dy]) => hits(x + dx, y + dy)) } }) }))
      check(row.over <= 0 && row.keys.length === 6 && row.keys.every(k => k.wide >= 44 && k.high >= 44 && k.corners), `${w} ${theme}: every key of the row is 44 px, corners too ${JSON.stringify(row)}`)
      await page.locator('.term-keys').screenshot({ path: `${OUT}/keys-${w}-${theme}.png` })
    }
    await page.setViewportSize({ width, height: 844 })
    await page.waitForTimeout(400)
    await button('terminal').focus()
    for (let i = 0; i < 14 && !await field.evaluate(e => e === document.activeElement); i++) await page.keyboard.press('Tab')
    const bar = await page.locator('.terminal-tabs').evaluate(e => ({ over: e.scrollWidth - e.clientWidth, sideways: document.scrollingElement.scrollWidth > innerWidth }))
    check(await field.evaluate(e => e === document.activeElement) && await hint.isVisible() && bar.over <= 0 && !bar.sideways, `${say} Tab into it does, and the bar has room for it ${JSON.stringify(bar)}`)
    await page.screenshot({ path: `${OUT}/leave-${width}-${theme}.png` })
    await page.keyboard.press('F6')
    await page.waitForTimeout(300)
    check(await at() === 'terminal', `${say} F6 leads to the button`)
    await button('chat').tap()
    check(!await hint.isVisible(), `${say} after a touch it is gone`)
  }

  // A menu of the CLI: the button in the chat that opens the terminal goes away with the chat.
  await draft.fill('/model')
  await page.keyboard.press('Escape')
  await page.locator('[data-workspace-composer] button[type="submit"], [data-workspace-composer] [data-composer-send]').first().click()
  await page.waitForSelector('[data-cli-open-terminal]')
  await button('files').click(); await button('terminal').click()
  check((await button('chat').getAttribute('aria-label')).includes('waits for your answer') && await page.locator('[data-chat-waiting]').isVisible(), `${say} over the terminal, Chat is marked: ${await button('chat').getAttribute('aria-label')}`)
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${OUT}/waiting-${width}-${theme}.png` })
  await button('chat').click()
  await page.locator('[data-cli-open-terminal]').focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  check(await at() === 'pane', `${say} "Open terminal" in the card takes the focus along: ${await at()}`)
  await button('chat').click()
  await page.locator('[data-cli-open-terminal]').waitFor()
  await page.getByRole('button', { name: /^Cancel/ }).first().click()
  await page.locator('[data-cli-open-terminal]').waitFor({ state: 'detached' })
  if (width === 390 && theme === 'dark') {
    // What is said while the terminal covers the chat: back there, the newest line is in view.
    const ask = async () => {
      await draft.fill('Run the check again')
      await page.locator('[data-workspace-composer] button[type="submit"], [data-workspace-composer] [data-composer-send]').first().click()
      await page.waitForTimeout(600)
    }
    // A fresh agent's conversation first has to be longer than the screen; its first prompt can also replace
    // what an earlier agent of the session had left.
    await ask(); await page.waitForTimeout(14000)
    for (let i = 0; i < 5; i++) { await ask(); if ((await reading()).over > 0) break; await page.waitForTimeout(14000) }
    await page.locator('.conversation-scroll').evaluate(e => { e.scrollTop = e.scrollHeight })
    await page.waitForTimeout(200)
    const then = await reading()
    await button('terminal').click()
    await page.waitForTimeout(25000)
    await button('chat').click()
    await page.waitForTimeout(500)
    const now = await reading()
    await page.screenshot({ path: `${OUT}/newest-${width}-${theme}.png` })
    check(now.over > then.over && now.below < 48, `${say} new messages came in behind the terminal, and the newest is in view ${JSON.stringify([then, now])}`)
  }
  check(!closed, `${say} the terminal's connection stayed open`)
  // A session that opens on the terminal: its chat was never laid out before it is shown.
  await page.evaluate(() => localStorage.setItem('agenthub.preferredUi', 'terminal'))
  await page.reload()
  await page.waitForSelector('.terminal-companion .xterm-screen')
  await page.waitForTimeout(2500)
  const first = await look()
  await button('chat').click()
  await page.waitForTimeout(600)
  const seen = await reading()
  check(first.pane > 0 && !first.chat && (seen.over <= 0 || seen.below < 48), `${say} opened on the terminal, the chat then starts at its newest message ${JSON.stringify([first.chat, seen])}`)
  await context.close()
}
await browser.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exitCode = failed ? 1 : 0
