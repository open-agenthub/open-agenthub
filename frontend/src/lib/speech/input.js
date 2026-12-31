import { api } from '../../api.js'

/**
 * Speech input behind one interface, whatever recognises it (docs/conversation-mode.md):
 *
 *   unavailable()                      '' or the reason in words
 *   prepare()                          called inside the tap that starts the mode
 *   listen({ language, signal, may, onListening, onPartial, onEnd }) -> Promise<text>
 *   finish()                           ends the current utterance now, as a pause would
 *   suspend()                          closes the microphone at once; listen() ends with what was heard so far
 *   close()
 *
 * listen() ends by itself when the person pauses. It asks `may()` before it opens anything and once more
 * when the browser has answered, which can take as long as a person needs to find the button. It rejects with a SpeechError: `silent` when nothing
 * was said, `final` when another try cannot help, with `heard` for words from before an error, `service`
 * when the recogniser itself does not work, so that another source may. A further source, such as a model in the browser,
 * is another object with these functions.
 */
export class SpeechError extends Error {
  constructor(message, { silent = false, final = false, heard = '', service = false } = {}) { super(message); Object.assign(this, { silent, final, heard, service }) }
}

const DENIED = 'Microphone access denied. Allow microphone access for this site and browser, then try again.'
const NO_CAPTURE = 'Could not capture audio. Check that your microphone is connected and available.'
// Errors of the service, not of the person or the microphone.
const BROKEN = error => !['no-speech', 'aborted', 'not-allowed', 'audio-capture'].includes(error)
export const LONGEST_MS = 45000
const NOTHING_SAID_MS = 9000
const TOO_LONG = 'That was 45 seconds, the most at a time. Check the end of your text.'
const interrupted = (heard = '') => new SpeechError('Interrupted.', { silent: true, heard })

export function inputUnavailable(mode, scope = window) {
  const policy = scope.document?.permissionsPolicy || scope.document?.featurePolicy
  if (scope.isSecureContext === false) return 'Open the page over HTTPS to use the microphone.'
  if (policy?.allowsFeature?.('microphone') === false) return 'Microphone access is blocked by page policy.'
  if (mode === 'browser') return typeof (scope.SpeechRecognition || scope.webkitSpeechRecognition) === 'function' ? '' : 'This browser does not support speech recognition.'
  return recordingType(scope) ? '' : 'This browser does not support microphone recording.'
}

export function recordingType(scope = window) {
  return scope.navigator?.mediaDevices?.getUserMedia && typeof scope.MediaRecorder !== 'undefined'
    ? ['audio/webm', 'audio/mp4', 'audio/ogg'].find(type => scope.MediaRecorder.isTypeSupported?.(type)) : undefined
}

// Runs `begin`, which gets { done, fail }, until it settles or the signal aborts; `cleanup` runs once.
function utterance(signal, begin, cleanup) {
  return new Promise((resolve, reject) => {
    let over = false
    const end = (settle, value) => {
      if (over) return
      over = true
      signal?.removeEventListener('abort', abort)
      cleanup()
      settle(value)
    }
    const abort = () => end(reject, new DOMException('Aborted', 'AbortError'))
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort)
    begin({ done: value => end(resolve, value), fail: error => end(reject, error), over: () => over })
  })
}

const capture = async () => {
  try { return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }) }
  catch (error) { throw ['NotAllowedError', 'SecurityError'].includes(error?.name) ? new SpeechError(DENIED, { final: true }) : new SpeechError(NO_CAPTURE, { final: true }) }
}
const release = stream => stream?.getTracks().forEach(track => track.stop())

/** The browser's own recognition. It decides itself when the person has paused. */
export function browserInput() {
  let recognition = null, stream = null, timer, suspend = null
  const messages = {
    'service-not-allowed': 'This browser blocks its speech service. Check browser settings or use another browser.',
    network: 'The browser could not reach its speech service. Check your connection.',
    'language-not-supported': 'The browser’s speech service does not support this language. Choose another one.'
  }
  const drop = () => {
    clearTimeout(timer)
    const old = recognition
    recognition = null
    if (old) { old.onstart = old.onresult = old.onerror = old.onend = null; try { old.abort() } catch { /* already ended */ } }
    release(stream); stream = null
  }
  return {
    unavailable: () => inputUnavailable('browser'),
    prepare() {},
    finish() { try { recognition?.stop() } catch { /* already ended */ } },
    suspend() { suspend?.() },
    close: drop,
    listen({ language, signal, may = () => true, onListening, onPartial, onEnd }) {
      return utterance(signal, ({ done, fail, over }) => {
        const start = track => {
          const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
          let heard = '', error = null, started = false, tooLong = false
          if (!may()) return fail(interrupted())
          recognition = new Recognition()
          recognition.lang = language
          recognition.interimResults = true
          // Not stop(): that asks the service to finish and leaves the input open until it did.
          suspend = () => fail(interrupted(heard))
          recognition.onstart = () => { started = true; clearTimeout(timer); timer = setTimeout(() => { tooLong = true; this.finish() }, LONGEST_MS); onListening?.() }
          recognition.onresult = event => {
            heard = Array.from(event.results, result => result[0].transcript.trim()).join(' ').trim()
            onPartial?.(heard)
          }
          recognition.onspeechend = () => { release(stream); onEnd?.() }
          recognition.onerror = event => { error = event.error }
          // The one event every engine sends, and Safari its results without `isFinal`: judged here.
          recognition.onend = async () => {
            // Once: a second end would ask for a second microphone, and the first would stay open.
            recognition.onend = null
            release(stream)
            if (heard && tooLong) return fail(new SpeechError(TOO_LONG, { heard }))
            if (heard && !error) return done(heard)
            if (heard) return fail(new SpeechError('Speech recognition was cut off. Check the text.', { heard, service: BROKEN(error) }))
            // Some browsers cannot open their default input although the site can (docs/voice-input.md).
            if (error === 'audio-capture' && !track && navigator.mediaDevices?.getUserMedia) {
              if (!may()) return fail(interrupted())
              try {
                const live = await capture()
                if (over()) return release(live)
                if (!may()) { release(live); return fail(interrupted()) }
                stream = live
                return start(live.getAudioTracks()[0])
              } catch (failure) { return fail(failure) }
            }
            // Some browsers have the interface and no service behind it: it ends without ever starting.
            if (!error && !started) return fail(new SpeechError('Speech recognition did not start.', { service: true }))
            if (!error || error === 'no-speech' || error === 'aborted') return fail(new SpeechError('Nothing was heard.', { silent: true }))
            if (error === 'not-allowed') return fail(new SpeechError(DENIED, { final: true }))
            if (error === 'audio-capture') return fail(new SpeechError(NO_CAPTURE, { final: true }))
            fail(new SpeechError(messages[error] || 'Speech recognition failed.', { final: error === 'service-not-allowed', service: true }))
          }
          timer = setTimeout(() => fail(new SpeechError('Speech recognition did not start. Try again.', { service: true })), 30000)
          try { if (track) recognition.start(track); else recognition.start() }
          catch { fail(new SpeechError('Could not start speech recognition.', { service: true })) }
        }
        start()
      }, drop)
    }
  }
}

/**
 * Whether somebody speaks, from loudness samples 50 ms apart. The room is the quietest moment of the
 * last seconds: speech dips to it between syllables, a fan never leaves it. A threshold that followed
 * an average climbed into the speech itself and ended half of the recorded test sentences early
 * (tests/ConversationModeProof/pauses.mjs).
 */
export function pauseDetector({ pauseMs = 1700, startMs = 150, stepMs = 50, roomMs = 4000 } = {}) {
  const recent = []
  let before = 0, loud = 0, quiet = 0, spoke = false
  return level => {
    const smooth = (before + level) / 2
    before = level
    recent.push(smooth)
    if (recent.length > roomMs / stepMs) recent.shift()
    if (smooth > Math.max(0.003, Math.min(...recent) * 2.2)) { loud += stepMs; quiet = 0; if (loud >= startMs) spoke = true }
    else { quiet += stepMs; loud = 0 }
    return { spoke, ended: spoke && quiet >= pauseMs }
  }
}

/** A recording sent through the hub. The service takes whole recordings, so the page finds the pause. */
export function serverInput() {
  let context = null, recorder = null, stream = null, source = null, tick, limit, suspend = null
  const drop = () => {
    clearInterval(tick); clearTimeout(limit)
    if (recorder) { recorder.ondataavailable = recorder.onstop = recorder.onerror = null; if (recorder.state !== 'inactive') try { recorder.stop() } catch { /* gone */ } }
    source?.disconnect()
    release(stream)
    recorder = stream = source = null
  }
  const finish = () => { if (recorder?.state === 'recording') recorder.stop() }
  return {
    unavailable: () => inputUnavailable('hub'),
    // Created later than the tap, a phone keeps it suspended and every sample is silence.
    prepare() {
      const Context = window.AudioContext || window.webkitAudioContext
      if (!Context) return
      context ||= new Context()
      void context.resume?.()?.catch?.(() => {})
    },
    finish,
    suspend() { suspend?.() },
    close() { drop(); void context?.close?.()?.catch?.(() => {}); context = null },
    listen({ language, signal, may = () => true, onListening, onEnd }) {
      return utterance(signal, async ({ done, fail, over }) => {
        // While the browser still asks for permission; replaced once there is a recording.
        suspend = () => fail(interrupted())
        if (!may()) return fail(interrupted())
        try {
          const live = await capture()
          if (over()) return release(live)
          if (!may()) { release(live); return fail(interrupted()) }
          stream = live
          const type = recordingType(), chunks = []
          recorder = new MediaRecorder(live, { mimeType: type, audioBitsPerSecond: 64000 })
          // Unplugged, or taken by a call: the recorder would go on with silence.
          live.getAudioTracks()[0]?.addEventListener?.('ended', () => fail(new SpeechError('The microphone was disconnected.')))
          recorder.ondataavailable = event => { chunks.push(event.data) }
          recorder.onerror = () => fail(new SpeechError(NO_CAPTURE))
          let spoke = !context, asked = false, tooLong = false
          recorder.onstop = async () => {
            clearInterval(tick); clearTimeout(limit)
            release(live)
            if (!spoke && !asked) return fail(new SpeechError('Nothing was heard.', { silent: true }))
            onEnd?.()
            try {
              const text = (await api.transcribe(new Blob(chunks, { type }), signal, language)).trim()
              if (text && tooLong) fail(new SpeechError(TOO_LONG, { heard: text }))
              else if (text) done(text)
              else fail(new SpeechError('Nothing was heard.', { silent: true }))
            } catch { fail(new SpeechError('Transcription failed.')) }
          }
          this.finish = () => { asked = true; finish() }
          // The recording is transcribed; the track must not wait for the recorder's own end.
          suspend = () => { finish(); release(live) }
          recorder.start()
          onListening?.()
          limit = setTimeout(() => { tooLong = true; finish() }, LONGEST_MS)
          if (!context) return
          source = context.createMediaStreamSource(live)
          const analyser = context.createAnalyser(), samples = new Float32Array(analyser.fftSize = 1024), started = Date.now(), pause = pauseDetector()
          source.connect(analyser)
          tick = setInterval(() => {
            analyser.getFloatTimeDomainData(samples)
            const state = pause(Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length))
            spoke = state.spoke
            if (state.ended || !spoke && Date.now() - started > NOTHING_SAID_MS) finish()
          }, 50)
        } catch (error) { fail(error instanceof SpeechError ? error : new SpeechError(NO_CAPTURE)) }
      }, drop)
    }
  }
}

export const createInput = mode => mode === 'browser' ? browserInput() : serverInput()
