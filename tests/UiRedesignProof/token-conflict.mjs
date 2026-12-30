// A Git token stored or removed by another tab in the moment between this page's last look and its write (#823).
// The hub refuses, the page explains it and keeps the input. Against the real hub; every token it makes is removed again.
// Run: UI=https://<host> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node token-conflict.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const browser = await chromium.launch()
const PATS = `${UI}/api/credentials/git-pats`
async function walk(width, theme) {
  const phone = width === 390, tag = `${width}-${theme}`, host = `conflict-${tag}.example.com`, typed = `typed-token-${tag}`
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage(), said = []
  page.setDefaultTimeout(8000)
  page.on('console', message => said.push(message.text()))
  let headers, meanwhile = null
  const answers = []
  page.on('request', r => { headers = r.headers().authorization ? { authorization: r.headers().authorization } : headers })
  // The other tab acts once this page's request is on its way.
  await page.route('**/api/credentials/git-pats', async route => {
    if (meanwhile) { const act = meanwhile; meanwhile = null; await act() }
    const answer = await route.fetch()
    answers.push([answer.status(), route.request().postDataJSON().expectedId])
    await route.fulfill({ response: answer })
  })
  const list = async () => (await (await page.request.get(`${UI}/api/credentials`, { headers })).json()).gitPats.filter(p => p.host === host)
  const store = label => async () => assert.ok((await page.request.post(PATS, { headers, data: { kind: 'forgejo', host, token: 'other-tab', ...(label ? { label } : {}) } })).ok())
  const remove = async () => { for (const pat of await list()) await page.request.delete(`${PATS}/${pat.id}`, { headers }) }
  // What a refusal has to leave behind: words instead of raw JSON, the input, and the token nowhere else.
  async function refused(where, error, token, words) {
    await page.waitForSelector(error)
    const text = await page.innerText(error)
    assert.match(text, words, `${tag} ${where}`)
    assert.doesNotMatch(text, /409|[{}]/)
    assert.equal(await page.inputValue(token), typed)
    assert.equal(await page.evaluate(() => document.activeElement === document.body), false, `${tag} ${where}: the focus is still in the form`)
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.body.innerText]))
    assert.ok(!kept.includes(typed) && !said.join().includes(typed), `${tag} ${where}: the token is only in its field`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await page.locator(error).scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${OUT}/${where}-${tag}.png` })
    console.log(tag, where, '->', text)
  }
  try {
    await page.goto(UI)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'Sign in as alice' }).click()
    await page.waitForSelector('.shell')
    await page.goto(`${UI}/settings/connections`)
    await page.waitForSelector('[data-add-server]')
    const add = '[data-add-server] [type="submit"]', error = '[data-server-error]', field = '[data-server-token]'
    await page.fill('[data-server-host]', host); await page.fill(field, typed)
    meanwhile = store(); await page.click(add)
    await refused('connections-stored', error, field, /has been stored in the meantime/)
    const [other] = await list()
    assert.equal(other.kind, 'forgejo', 'the other token is untouched')
    meanwhile = remove; await page.click(add)
    await refused('connections-removed', error, field, /has been removed in the meantime/)
    await page.click(add); await page.waitForSelector('[data-server-added]:not(:empty)')
    assert.equal((await list()).length, 1)
    await remove()

    await page.goto(`${UI}/settings/credentials`)
    await page.waitForSelector('[data-git-pats]')
    await page.fill('[data-git-pat-host]', host); await page.fill('[data-git-pat-token]', typed); await page.fill('[data-git-pat-label-input]', 'work')
    meanwhile = store('Work'); await page.click('[data-git-pat-add]')
    await refused('credentials-stored', '[data-git-pat-error]', '[data-git-pat-token]', /with the label “work” has been stored in the meantime/)
    assert.match(await page.innerText('[data-git-pat-replaces]'), /A Forgejo token .* the kind stays the same/)
    await page.click('[data-git-pat-add]')
    await page.waitForFunction(() => !document.querySelector('[data-git-pat-token]').value)
    assert.equal((await list()).length, 1, 'replaced after the second press')
    assert.deepEqual(answers.map(([status]) => status), [409, 409, 200, 409, 200])
    assert.deepEqual(answers.map(([, id]) => id === 'none'), [true, false, true, true, false])
    // Make default: the entry is removed while its button is pressed.
    await store()(); await page.reload()
    const second = page.locator(`[data-git-pat="${host}"] [data-git-pat-make-default]`)
    await second.waitFor(); meanwhile = remove; await second.click()
    await page.waitForSelector('[data-git-pat-error]')
    assert.match(await page.innerText('[data-git-pat-error]'), /has been removed in the meantime/)
    console.log(tag, 'all answers', JSON.stringify(answers.map(([status]) => status)))
  } finally { if (headers) await remove(); await context.close() }
}
try { for (const [width, theme] of [[1440, 'light'], [390, 'dark'], [1440, 'dark'], [390, 'light']]) await walk(width, theme) } finally { await browser.close() }
