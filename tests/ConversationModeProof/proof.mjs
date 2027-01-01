// Conversation mode in real Chromium over the built app; see README.md.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from '../../browser-runtime/node_modules/playwright-core/index.mjs'
import { startHub } from './hub.mjs'

const dist = resolve(process.argv[2] || '../../frontend/dist'), only = process.argv[3]
// Two seconds of a tone that swells like syllables, then six of silence, again and again.
const dir = mkdtempSync(join(tmpdir(), 'conversation-')), rate = 48000, samples = rate * 8, wav = Buffer.alloc(44 + samples * 2)
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
for (let i = 0; i < rate * 2; i++) wav.writeInt16LE(Math.round(14000 * Math.sin(i * 2 * Math.PI * 300 / rate) * Math.max(0, Math.sin(i * 2 * Math.PI * 2 / rate))), 44 + i * 2)
writeFileSync(join(dir, 'speech.wav'), wav)

// Headless Chromium has no voices. This engine records what it is given, for as long as it would take,
// and fails the run when a microphone is open meanwhile.
function engine({ voices }) {
  window.said = []; window.overlap = 0; window.mics = new Set()
  const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async options => {
    const stream = await open(options)
    for (const track of stream.getTracks()) { window.mics.add(track); const stop = track.stop.bind(track); track.stop = () => { window.mics.delete(track); stop() } }
    if (window.speaking) window.overlap += 1
    return stream
  }
  if (!voices) return
  let timer
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => voices, addEventListener() {}, removeEventListener() {},
    cancel() { clearTimeout(timer); window.speaking = false },
    speak(utterance) {
      if (utterance.volume === 0) return
      if (window.mics.size) window.overlap += 1
      window.speaking = true
      window.said.push({ text: utterance.text, voice: utterance.voice.name, lang: utterance.lang })
      timer = setTimeout(() => { window.speaking = false; utterance.onend?.() }, window.speechMs ?? 500)
    } } })
}
const VOICES = [{ name: 'English', lang: 'en-US', localService: true, default: true }, { name: 'Deutsch', lang: 'de-DE', localService: true, default: false }, { name: 'Cloud', lang: 'de-DE', localService: false, default: false }]
const browser = await chromium.launch({ args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--autoplay-policy=no-user-gesture-required',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(dir, 'speech.wav')}`] })
const MENU = JSON.parse(readFileSync(new URL('../../frontend/src/lib/cli-question-screens.json', import.meta.url), 'utf8')).claude80x24.screen
const SIZES = { desktop: { viewport: { width: 1440, height: 900 } }, phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } }

async function open(hub, { size = 'desktop', voices = VOICES, theme = 'light', context, prepare, ...options } = {}) {
  context ||= await browser.newContext({ ...SIZES[size], locale: 'de-DE', colorScheme: theme, permissions: ['microphone'], ...options })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  page.errors = []
  page.on('pageerror', error => page.errors.push(String(error)))
  await page.addInitScript(engine, { voices })
  if (prepare) await page.addInitScript(...prepare)
  await page.goto(hub.url + '/s/s1')
  await page.locator('[data-conversation-start]').waitFor()
  await page.waitForTimeout(600)
  return page
}
const phase = (page, name, timeout) => page.locator(`[data-conversation-mode][data-phase="${name}"]`).waitFor({ state: 'attached', timeout })
const press = (page, selector) => page.context()._options?.hasTouch ? page.locator(selector).tap() : page.locator(selector).click()
async function begin(page) { await press(page, '[data-conversation-start]'); await phase(page, 'notice'); await press(page, '[data-conversation-main]') }
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + '.png') }) }
const fits = async (page, name) => {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  const box = await page.locator('[data-conversation-stop]').boundingBox(), view = page.viewportSize()
  assert.ok(wide <= 0 && box && box.y + box.height <= view.height && box.x + box.width <= view.width, `${name}: overflow ${wide}, Stop ${JSON.stringify(box)}`)
}

const cases = {
  async 'round trip, twice, at both sizes and in both themes'() {
    for (const [size, theme] of [['desktop', 'light'], ['desktop', 'dark'], ['phone', 'light'], ['phone', 'dark']]) {
      const hub = await startHub({ dist }), page = await open(hub, { size, theme }), label = `${size}-${theme}`
      hub.answer = 'Der Build ist grün und der **Pull Request** ist offen.\n\n```sh\nnpm run secret\n```\nDas Review und das Deployment fehlen noch.'
      hub.workMs = 1500
      await shot(page, `${label}-0-button`)
      // The model's name keeps the room it has without the button.
      const chip = () => page.evaluate(() => document.querySelector('.message-composer .model-switch')?.getBoundingClientRect().width)
      const withButton = await chip()
      await page.locator('.message-composer textarea').fill('x'); const without = await chip(); await page.locator('.message-composer textarea').fill('')
      if (size === 'phone') assert.ok(withButton >= without - 1, `model ${withButton} px, without the button ${without} px`)
      await press(page, '[data-conversation-start]')
      await phase(page, 'notice'); await fits(page, 'notice'); await shot(page, `${label}-1-notice`)
      assert.equal(await page.evaluate(() => window.mics.size), 0)
      await press(page, '[data-conversation-main]')
      await phase(page, 'listening'); await fits(page, 'listening'); await shot(page, `${label}-2-listening`)
      await phase(page, 'confirm'); await fits(page, 'confirm'); await shot(page, `${label}-3-countdown`)
      assert.equal(await page.locator('[data-conversation-text]').innerText(), 'Entwurf prüfen')
      assert.deepEqual(hub.sent, [])
      await phase(page, 'working'); await fits(page, 'working'); await shot(page, `${label}-4-working`)
      await page.evaluate(() => { window.speechMs = 1200 })
      await phase(page, 'speaking'); await fits(page, 'speaking'); await shot(page, `${label}-5-speaking`)
      await phase(page, 'listening')
      const said = await page.evaluate(() => window.said)
      assert.deepEqual(said.map(item => item.text), ['Der Build ist grün und der Pull Request ist offen.', 'Code ausgelassen.', 'Das Review und das Deployment fehlen noch.'])
      assert.ok(said.every(item => item.voice === 'Deutsch'))
      if (size === 'desktop' && theme === 'light') { await phase(page, 'confirm'); await phase(page, 'speaking', 30000); assert.equal(hub.sent.length, 2) }
      await press(page, '[data-conversation-stop]')
      await page.locator('[data-conversation-start]').waitFor()
      assert.equal(await page.evaluate(() => window.mics.size), 0)
      assert.equal(await page.evaluate(() => window.overlap), 0)
      assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-conversation-start')), true)
      assert.deepEqual(page.errors, [])
      await page.context().close(); hub.close()
    }
  },
  async 'keyboard only, and a key stops the countdown'() {
    const hub = await startHub({ dist }), page = await open(hub)
    await page.locator('[data-conversation-start]').focus()
    await page.keyboard.press('Enter')
    await phase(page, 'notice')
    const focused = () => page.evaluate(() => Object.keys(document.activeElement.dataset).filter(key => key.startsWith('conversation')).join())
    assert.equal(await focused(), 'conversationMain')
    await page.keyboard.press('Space')
    await phase(page, 'confirm')
    await page.keyboard.press('Tab')
    await page.waitForTimeout(5500)
    assert.deepEqual(hub.sent, [])
    assert.equal(await focused(), 'conversationEdit')
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.message-composer textarea').inputValue(), 'Entwurf prüfen')
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA')
    // Not with a draft in the field.
    assert.equal(await page.locator('[data-conversation-start]').count(), 0)
    await page.locator('.message-composer textarea').fill('')
    await page.locator('[data-conversation-start]').focus()
    await page.keyboard.press('Enter')
    await phase(page, 'listening')
    await page.keyboard.press('Escape')
    await page.locator('[data-conversation-start]').waitFor()
    assert.equal(await page.evaluate(() => window.mics.size), 0)
    await page.context().close(); hub.close()
  },
  async 'an approval is announced and only a hand answers it'() {
    const hub = await startHub({ dist }), page = await open(hub, { size: 'phone' })
    hub.onMessage = () => setTimeout(() => { hub.permissions = [{ id: 'p1', tool: 'Bash', summary: 'Bash command' }]; hub.set('waiting') }, 500)
    await begin(page)
    await phase(page, 'attention', 40000)
    await page.locator('[data-approval]').waitFor(); await fits(page, 'attention'); await shot(page, 'phone-6-approval')
    const heard = hub.transcribed
    await page.waitForTimeout(9000)
    assert.equal(hub.transcribed, heard)
    assert.deepEqual(hub.decided, [])
    assert.equal(await page.evaluate(() => window.mics.size), 0)
    assert.deepEqual(await page.evaluate(() => window.said.map(item => item.text)), ['Der Agent braucht deine Freigabe. Bitte entscheide am Bildschirm.'])
    await press(page, '[data-conversation-main]')
    // On the row, not on a button in it: the next Enter must not approve.
    assert.equal(await page.evaluate(() => document.activeElement.matches('[data-approval]')), true)
    await page.keyboard.press('Enter'); await page.keyboard.press('Space'); await page.waitForTimeout(300)
    assert.deepEqual(hub.decided, [])
    // The agent itself can still be stopped, and the button above ends only the mode.
    assert.equal(await page.locator('[data-conversation-stop]').getAttribute('aria-label'), 'End conversation mode')
    assert.equal(await page.locator('[data-conversation-halt]').isVisible(), true)
    await page.locator('[data-approval] .primary').tap()
    await phase(page, 'working')
    assert.deepEqual(hub.decided, ['allow'])
    hub.reply('Erledigt, und das war es.')
    await phase(page, 'speaking')
    await page.context().close(); hub.close()
  },
  async 'Show it never puts the focus on an answer, whatever asks'() {
    const cards = {
      'approval without a summary': hub => { hub.permissions = [{ id: 'p1', tool: 'Bash', summary: '' }]; hub.set('waiting') },
      decision: hub => { hub.decisions = [{ id: 'd1', status: 'pending', question: 'Deploy now?', options: ['Yes', 'No'], allowText: false, canAnswer: true, urgency: 'normal', createdAt: new Date().toISOString() }] },
      secret: hub => { hub.secrets = [{ id: 'q1', sessionId: 's1', name: 'API_TOKEN', delivery: 'env', status: 'pending', canAnswer: true, access: 'Owner', createdAt: new Date().toISOString() }] },
      'question in the terminal': hub => { hub.screen('\r\n' + [MENU].flat().join('\r\n').replace(/\r?\n/g, '\r\n')); hub.set('waiting') }
    }
    for (const [name, ask] of Object.entries(cards)) for (const size of ['phone', 'desktop']) {
      const hub = await startHub({ dist }), page = await open(hub, { size })
      hub.onMessage = () => setTimeout(() => ask(hub), 300)
      try {
        await begin(page); await phase(page, 'attention', 45000)
        await fits(page, name)
        await page.locator('[data-conversation-main]').focus()
        await page.keyboard.press('Enter')
        const focus = await page.evaluate(() => ({ tag: document.activeElement.tagName, tabIndex: document.activeElement.tabIndex, text: document.activeElement.textContent.slice(0, 40) }))
        assert.ok(!['BUTTON', 'INPUT', 'TEXTAREA', 'BODY', 'A', 'SELECT'].includes(focus.tag) && focus.tabIndex === -1, JSON.stringify(focus))
        await page.keyboard.press('Enter'); await page.waitForTimeout(200)
        assert.deepEqual(hub.decided, [])
        assert.equal(hub.sent.length, 1)
      } catch (error) { error.message = `${name}, ${size}: ${error.message} ${page.errors}`; throw error }
      await page.context().close(); hub.close()
    }
  },
  async 'stopping the agent and ending the mode are two things, also in chat mode'() {
    for (const uiMode of ['terminal', 'chat']) {
      const hub = await startHub({ dist, uiMode }), page = await open(hub, { size: 'phone' })
      hub.onMessage = () => {}; hub.workMs = 60000
      await press(page, '[data-conversation-start]'); await phase(page, 'notice')
      assert.equal(await page.locator('[data-conversation-stop]').innerText(), 'Cancel')
      await press(page, '[data-conversation-main]')
      await phase(page, 'working', 45000); await fits(page, 'working')
      if (uiMode === 'terminal') await shot(page, 'phone-13-working')
      await press(page, '[data-conversation-halt]')
      await phase(page, 'paused')
      assert.equal(hub.interrupted, 1)
      assert.match(await page.locator('[data-conversation-note]').innerText(), /stopped the agent/)
      await press(page, '[data-conversation-stop]')
      await page.locator('[data-conversation-start]').waitFor()
      assert.equal(hub.interrupted, 1)
      await page.context().close(); hub.close()
    }
  },
  async 'a quote taken while listening stays, and a screen reader hears the countdown'() {
    const hub = await startHub({ dist }), page = await open(hub)
    hub.reply('Original answer')
    await page.locator('[aria-label="Quote message"]').first().waitFor()
    await begin(page); await phase(page, 'listening')
    await page.locator('[aria-label="Quote message"]').first().click()
    await phase(page, 'confirm')
    assert.match(await page.locator('[data-conversation-status]').textContent(), /^You said: Entwurf prüfen\. It is sent in 4 seconds/)
    await page.locator('[data-conversation-ended]').waitFor()
    assert.equal(await page.locator('.message-composer textarea').inputValue(), '> Original answer\n\nEntwurf prüfen')
    assert.deepEqual(hub.sent, [])
    await page.context().close(); hub.close()
  },
  async 'browser, then server: a broken browser service moves on to the real hub route, once'() {
    const hub = await startHub({ dist, dictationSources: ['browser', 'hub'] }), page = await open(hub, { size: 'phone' })
    await page.evaluate(() => {
      window.tries = 0
      window.SpeechRecognition = window.webkitSpeechRecognition = class {
        start() { window.tries += 1; setTimeout(() => { this.onstart?.(); this.onerror?.({ error: 'network' }); this.onend?.() }, 50) }
        stop() {} abort() {}
      }
    })
    await press(page, '[data-conversation-start]'); await phase(page, 'notice')
    assert.match(await page.locator('.conversation-card').innerText(), /browser vendor\..*through this hub to the transcription service/s)
    await fits(page, 'notice for two places'); await shot(page, 'phone-14-two-places')
    await press(page, '[data-conversation-main]')
    await page.locator('[data-conversation-note]').waitFor()
    assert.match(await page.locator('[data-conversation-note]').innerText(), /now goes through this hub/); await shot(page, 'phone-15-switched')
    await page.locator('.options summary').tap()
    assert.equal(await page.locator('[data-conversation-destination]').innerText(), 'Your voice goes to this hub’s transcription service.')
    await phase(page, 'confirm', 40000)
    assert.equal(await page.locator('[data-conversation-text]').innerText(), 'Entwurf prüfen')
    await press(page, '[data-conversation-stop]')
    // Plain dictation has moved on too; its own first notice names the hub and not the browser.
    await page.locator('.message-composer textarea').fill('')
    let asked = ''
    page.once('dialog', dialog => { asked = dialog.message(); return dialog.accept() })
    await page.locator('.voice-input').tap()
    await page.getByText(/Recording up to/).waitFor()
    assert.match(asked, /through this hub/); assert.doesNotMatch(asked, /browser/)
    assert.equal(await page.evaluate(() => window.tries), 1)
    await page.context().close(); hub.close()
  },
  async 'a refusal in any form moves nothing; a browser without a service costs one attempt'() {
    const hub = await startHub({ dist, dictationSources: ['browser', 'hub'] })
    // Before the page loads: the dictation button takes the class when it is created.
    const recognition = how => [how => {
      window.tries = 0; window.opened = 0
      const open = navigator.mediaDevices.getUserMedia
      navigator.mediaDevices.getUserMedia = options => { window.opened += 1; return open(options) }
      window.SpeechRecognition = window.webkitSpeechRecognition = class {
        start() {
          window.tries += 1
          if (how === 'throws') throw new DOMException('no', 'NotAllowedError')
          setTimeout(() => { if (how === 'event') this.onerror?.({ error: 'not-allowed' }); this.onend?.() }, 30)
        }
        stop() {} abort() {}
      }
    }, how]
    for (const how of ['throws', 'event']) {
      const page = await open(hub, { size: 'phone', prepare: recognition(how) })
      page.on('dialog', dialog => dialog.accept())
      await begin(page)
      await page.locator('[data-conversation-ended]').waitFor()
      assert.match(await page.locator('[data-conversation-ended]').innerText(), /access denied/)
      await page.locator('.voice-input').tap()
      await page.getByText(/access denied/).last().waitFor()
      await page.waitForTimeout(500)
      assert.deepEqual(await page.evaluate(() => [window.tries, window.opened, window.mics.size]), [2, 0, 0], how)
      await page.context().close()
    }
    const page = await open(hub, { prepare: recognition('no service') })
    page.on('dialog', dialog => dialog.accept())
    await page.locator('.voice-input').click()
    await page.getByText(/now goes through this hub/).waitFor()
    await page.locator('.voice-input').click()
    await page.getByText(/Recording up to/).waitFor()
    assert.deepEqual(await page.evaluate(() => [window.tries, window.opened]), [1, 1])
    assert.equal(hub.transcribed, 0)
    await page.context().close(); hub.close()
  },
  async 'two tabs: the newer one has the conversation'() {
    const hub = await startHub({ dist }), first = await open(hub)
    hub.onMessage = () => {}
    await begin(first); await phase(first, 'listening')
    const second = await open(hub, { context: first.context() })
    await begin(second); await phase(second, 'listening')
    await first.locator('[data-conversation-ended]').waitFor()
    assert.match(await first.locator('[data-conversation-ended]').innerText(), /another tab/)
    assert.equal(await first.evaluate(() => window.mics.size), 0)
    await first.context().close(); hub.close()
  },
  async 'lines the CLI adds itself are neither read nor in the way of the answer'() {
    const hub = await startHub({ dist }), page = await open(hub)
    const reply = hub.reply
    hub.reply = text => {
      reply(text)
      hub.entries.push({ role: 'note', text: 'NICHT VORLESEN: Background task finished', notice: { kind: 'task', state: 'finished' } })
    }
    hub.answer = 'Der Build ist grün.'
    await begin(page); await phase(page, 'speaking', 40000); await phase(page, 'listening', 40000)
    const said = await page.evaluate(() => window.said)
    assert.match(JSON.stringify(said), /Der Build ist grün/)
    assert.doesNotMatch(JSON.stringify(said), /NICHT VORLESEN/)
    await page.getByText('NICHT VORLESEN: Background task finished').waitFor()
    await page.context().close(); hub.close()
  },
  async 'an answer that comes by itself is read too, also after the page was away'() {
    const hub = await startHub({ dist }), page = await open(hub, { size: 'phone' })
    const goesOn = text => { hub.entries.push({ role: 'note', text: 'NICHT VORLESEN: Task finished', notice: { kind: 'task', state: 'finished' } }); hub.reply(text) }
    const said = () => page.evaluate(() => JSON.stringify(window.said))
    const heard = async text => { for (let i = 0; i < 80 && !(await said()).includes(text); i++) await page.waitForTimeout(250); assert.ok((await said()).includes(text), text + ': ' + await said()) }
    hub.answer = 'Die Tests laufen.'
    // Long enough for the next answer to be complete. Once the page listens, the recording speaks again.
    await page.evaluate(() => { window.speechMs = 4000 })
    await begin(page); await phase(page, 'speaking', 40000)
    goesOn('Alle Tests sind grün.')
    await heard('Alle Tests sind grün.')
    assert.equal(await page.evaluate(() => window.mics.size), 0)
    const hide = hidden => page.evaluate(value => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' }); document.dispatchEvent(new Event('visibilitychange')) }, hidden)
    await hide(true); await phase(page, 'paused')
    goesOn('Der Build ist fertig.')
    await page.waitForTimeout(4000)
    assert.ok(!(await said()).includes('Der Build ist fertig.'))
    await hide(false); await page.waitForTimeout(1500)
    assert.ok(!(await said()).includes('Der Build ist fertig.'))
    await press(page, '[data-conversation-main]')
    await heard('Der Build ist fertig.')
    // The second one was cut short by the page going away, so Continue starts its sentence again.
    for (const [text, times] of [['Die Tests laufen.', 1], ['Alle Tests sind grün.', 2], ['Der Build ist fertig.', 1]]) assert.equal((await said()).split(text).length - 1, times, text)
    assert.ok(!(await said()).includes('NICHT VORLESEN'))
    await page.context().close(); hub.close()
  },
  async 'a page in the background neither listens nor speaks'() {
    const hub = await startHub({ dist }), page = await open(hub, { size: 'phone' })
    await begin(page); await phase(page, 'listening')
    const hide = hidden => page.evaluate(value => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' }); document.dispatchEvent(new Event('visibilitychange')) }, hidden)
    await hide(true); await phase(page, 'paused')
    assert.equal(await page.evaluate(() => window.mics.size), 0)
    await page.waitForTimeout(3000)
    assert.equal(hub.transcribed, 0)
    await hide(false); await shot(page, 'phone-7-paused')
    await press(page, '[data-conversation-main]'); await phase(page, 'listening')
    await page.context().close(); hub.close()
  },
  async 'no voice for the language: said in a line, and it goes on'() {
    const hub = await startHub({ dist }), page = await open(hub, { voices: [VOICES[0], VOICES[2]] })
    hub.answer = 'Der Build ist grün und das Review ist offen.'
    await begin(page); await phase(page, 'working', 40000); await phase(page, 'listening', 40000)
    assert.match(await page.locator('[data-conversation-note]').innerText(), /No German voice on this device/)
    assert.deepEqual(await page.evaluate(() => window.said), [])
    await shot(page, 'desktop-8-no-voice')
    await page.context().close()
    // The real engine of this browser, which has no voices at all.
    const real = await open(hub, { voices: null })
    await begin(real); await phase(real, 'working', 40000); await phase(real, 'listening', 40000)
    assert.match(await real.locator('[data-conversation-note]').innerText(), /No German voice on this device/)
    await real.context().close(); hub.close()
  },
  async 'a refused microphone ends the mode with the reason'() {
    const hub = await startHub({ dist }), page = await open(hub, { size: 'phone' })
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError') } })
    await begin(page)
    await page.locator('[data-conversation-ended]').waitFor()
    assert.match(await page.locator('[data-conversation-ended]').innerText(), /Microphone access denied/)
    await shot(page, 'phone-9-refused')
    await page.context().close(); hub.close()
  },
  async 'Cursor and OpenClaw: the button names the reason, dictation stays'() {
    for (const agent of ['Cursor', 'OpenClaw']) {
      const hub = await startHub({ dist, agent }), page = await open(hub, { size: 'phone' })
      // aria-disabled, which Playwright would wait for.
      await page.locator('[data-conversation-start]').tap({ force: true })
      assert.match(await page.locator('[data-conversation-ended]').innerText(), new RegExp(agent + ' offers only its terminal'))
      assert.equal(await page.locator('.voice-input').count(), 1)
      if (agent === 'Cursor') await shot(page, 'phone-10-cursor')
      await page.context().close(); hub.close()
    }
    const hub = await startHub({ dist, dictationMode: 'off' })
    const context = await browser.newContext(SIZES.phone), page = await context.newPage()
    await page.goto(hub.url + '/s/s1'); await page.locator('.message-composer textarea').waitFor()
    assert.equal(await page.locator('[data-conversation-start]').count(), 0)
    await context.close(); hub.close()
  },
  async 'chat mode, which has a composer and a conversation of its own'() {
    for (const size of ['phone', 'desktop']) {
      const hub = await startHub({ dist, uiMode: 'chat' }), page = await open(hub, { size })
      hub.answer = 'Der Build ist grün und das Review ist offen.'
      const chip = () => page.evaluate(() => document.querySelector('.message-composer .model-switch').getBoundingClientRect().width), wide = await chip()
      await page.locator('[data-chat-input]').fill('x'); assert.ok(size === 'desktop' || wide >= await chip() - 1); await page.locator('[data-chat-input]').fill('')
      await shot(page, `${size}-12-chat`)
      await begin(page); await phase(page, 'speaking', 40000); await fits(page, 'chat')
      await phase(page, 'listening')
      assert.deepEqual(hub.sent, ['Entwurf prüfen'])
      assert.deepEqual(await page.evaluate(() => window.said.map(item => item.text)), [hub.answer])
      await press(page, '[data-conversation-stop]')
      assert.equal(await page.locator('[data-chat-input]').inputValue(), '')
      assert.equal(await page.evaluate(() => window.overlap), 0)
      await page.context().close(); hub.close()
    }
  },
  async 'a long answer: the beginning, then more on request; reduced motion stands still'() {
    const hub = await startHub({ dist }), page = await open(hub, { reducedMotion: 'reduce' })
    hub.answer = 'Der Test Nummer eins ist grün und das Ergebnis ist gut. '.repeat(40)
    await page.evaluate(() => { window.speechMs = 60 })
    await begin(page); await phase(page, 'listening')
    assert.equal(await page.locator('.conversation-card .mark').evaluate(node => getComputedStyle(node).animationName), 'none')
    await phase(page, 'speaking', 40000)
    await page.locator('[data-conversation-more]').waitFor(); await shot(page, 'desktop-11-read-on')
    const said = await page.evaluate(() => window.said.map(item => item.text))
    assert.ok(said.join(' ').length < 760)
    assert.match(said.join(' '), /Der Rest steht auf dem Bildschirm\.$/)
    await page.locator('[data-conversation-more]').click()
    await page.waitForFunction(count => window.said.length > count + 3, said.length)
    await page.context().close(); hub.close()
  }
}
let failed = 0
for (const [name, run] of Object.entries(cases)) {
  if (only && !name.includes(only)) continue
  const started = Date.now()
  try { await run(); console.log('PASS', name, `${((Date.now() - started) / 1000).toFixed(1)} s`) } catch (error) {
    failed += 1; console.log('FAIL', name, '\n  ', String(error.message).split('\n').slice(0, 12).join('\n   '))
    if (process.env.SHOTS) for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: join(process.env.SHOTS, 'failed.png') }).catch(() => {})
  }
  for (const context of browser.contexts()) await context.close()
}
await browser.close()
rmSync(dir, { recursive: true })
process.exit(failed ? 1 : 0)
