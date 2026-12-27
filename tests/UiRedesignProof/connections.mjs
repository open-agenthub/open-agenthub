// The Connections page (#783) against the real hub: adds, replaces and removes a Git token by
// clicking and compares the page with what the API stored; then measures the page at four sizes.
// Run: UI=https://<host> OUT=<dir> PLAYWRIGHT_FROM=<file next to node_modules> node connections.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url)('playwright')
const { UI, OUT } = process.env
mkdirSync(OUT, { recursive: true })
const HOST = 'proof-783.example.com'
const browser = await chromium.launch()
// `answers` replaces single API answers, for states the rig cannot reach.
async function open(width, theme, answers = {}) {
  const phone = width === 390
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, ignoreHTTPSErrors: true, hasTouch: phone, isMobile: phone, colorScheme: theme, reducedMotion: 'reduce' })
  await context.addInitScript(value => localStorage.setItem('agenthub.theme', value), theme)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path in answers && route.request().method() === 'GET') {
      if (answers[path] === null) return route.fulfill({ status: 503, body: '' })
      if (path === '/api/config') { const real = await route.fetch(); return route.fulfill({ response: real, json: { ...await real.json(), ...answers[path] } }) }
      return route.fulfill({ json: answers[path] })
    }
    return route.continue()
  })
  await page.goto(UI)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Sign in as alice' }).click()
  await page.waitForSelector('.shell')
  if (phone) await page.locator('[data-phone-bar] [data-navigation-toggle]').click()
  await page.locator('.side').getByRole('button', { name: 'Connections' }).click()
  await page.waitForSelector('[data-add-server]')
  return page
}
async function measure(page, name, least) {
  const found = await page.evaluate(least => {
    const box = document.querySelector('[data-connections]')
    const small = [...box.querySelectorAll('button, a, input, select')].filter(e => e.getClientRects().length)
      .map(e => [e.textContent.trim().slice(0, 30) || e.placeholder, Math.round(e.getBoundingClientRect().height)]).filter(([, h]) => h < least)
    return { small, sideways: Math.max(document.documentElement.scrollWidth - innerWidth, box.scrollWidth - box.clientWidth) }
  }, least)
  assert.deepEqual(found, { small: [], sideways: 0 }, name)
  await page.locator('[data-connections]').screenshot({ path: `${OUT}/${name}.png` })
  await page.evaluate(() => { const box = document.querySelector('[data-connections]'); box.scrollTop = box.scrollHeight })
  await page.locator('[data-connections]').screenshot({ path: `${OUT}/${name}-end.png` })
  console.log(name, 'nothing under', least, 'px, no sideways scroll')
}
const full = {
  '/api/config': { gitEnabled: true, browserEnabled: true, telegramEnabled: true, signalEnabled: true, slackEnabled: false },
  '/api/credentials': { openAiApiKey: true, sshPrivateKey: true, gitPats: [{ id: '1', kind: 'gitlab', host: 'git.example.com', label: 'work', isDefault: true }] },
  '/api/credentials/accounts': { Claude: [{ id: 'a', label: 'Work', isDefault: true }], Cursor: [{ id: 'b', label: 'Old', needsLogin: true }] },
  '/api/git/providers': [{ id: 'gh', type: 'github', displayName: 'GitHub', connected: true, username: 'alice' }, { id: 'gl', type: 'gitlab', displayName: 'GitLab', connected: false }],
  '/api/mcp-servers': [{ id: '1', name: 'search-index', description: 'Looks up products' }],
  '/api/chat/me': { telegram: { configured: true, linked: true, enabled: true }, signal: { configured: true, number: null, verified: false, enabled: true } }
}
try {
  await Promise.all([
    (async () => {
      const page = await open(1440, 'light')
      const stored = async () => {
        const wait = page.waitForResponse(r => new URL(r.url()).pathname === '/api/credentials' && r.request().method() === 'GET')
        await page.click('[data-add-server] [type="submit"]')
        const answer = await wait
        return { pats: (await answer.json()).gitPats.filter(p => p.host === HOST), headers: { authorization: answer.request().headers().authorization } }
      }
      await page.selectOption('[data-server-kind]', 'forgejo')
      await page.fill('[data-server-host]', HOST)
      await page.fill('[data-server-token]', 'proof-token-one')
      const first = await stored()
      try {
        assert.equal(first.pats.length, 1)
        assert.equal(first.pats[0].kind, 'forgejo')
        await page.waitForSelector(`[data-connection="token-${first.pats[0].id}"]`)
        assert.equal(await page.inputValue('[data-server-token]'), '')
        assert.ok(!(await page.content()).includes('proof-token-one'), 'the token is not in the page any more')
        await page.fill('[data-server-host]', HOST.toUpperCase())
        await page.waitForSelector('[data-server-replaces]')
        await page.fill('[data-server-token]', 'proof-token-two')
        const second = await stored()
        assert.deepEqual(second.pats.map(p => p.id), [first.pats[0].id], 'replaced, not added')
        await page.fill('[data-server-host]', 'https://git.example.com/path')
        await page.fill('[data-server-token]', 'proof-token-three')
        await page.click('[data-add-server] [type="submit"]')
        await page.waitForSelector('[data-server-error]')
        assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-server-host]')), true)
        console.log('token stored, replaced and a bad address refused:', await page.innerText('[data-server-error]'))
      } finally {
        for (const pat of first.pats) await page.request.delete(`${UI}/api/credentials/git-pats/${pat.id}`, { headers: first.headers })
      }
      for (const [id, address] of [['Claude', '/settings/credentials'], ['mcp-new', '/settings/mcp']]) {
        await page.locator(`[data-connection="${id}"] button`).click()
        await page.waitForURL(url => url.pathname === address)
        await page.goBack()
        await page.waitForSelector('[data-add-server]')
      }
      console.log('buttons open their settings address, Back returns')
    })(),
    ...[[1440, 'light', 40], [1440, 'dark', 40], [390, 'light', 44], [390, 'dark', 44]].map(async ([width, theme, least]) => {
      const page = await open(width, theme, full)
      await measure(page, `connections-${width}-${theme}`, least)
    }),
    (async () => {
      const page = await open(390, 'light', { ...full, '/api/credentials': null, '/api/chat/me': null })
      assert.equal(await page.locator('[data-connections]').getByText('Not connected', { exact: true }).count(), 1, 'only GitLab, which did answer')
      await measure(page, 'connections-failed-390', 44)
    })()
  ])
} finally { await browser.close() }
