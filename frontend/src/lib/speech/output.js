import { primary } from './text.js'

/**
 * A voice for the language that runs on this device, or null. A voice with `localService` false sends
 * the text to its vendor; an answer can quote anything the agent has read, so those are never used.
 */
export function pickVoice(voices, language, preferred = []) {
  const same = voices.filter(voice => voice.localService === true && primary(voice.lang) === primary(language))
  const region = tag => String(tag).replace('_', '-').toLowerCase()
  for (const wanted of [language, ...preferred])
    if (/[-_]/.test(wanted)) { const match = same.find(voice => region(voice.lang) === region(wanted)); if (match) return match }
  return same.find(voice => voice.default) || same[0] || null
}

/** The browser's speech synthesis: speak(sentences, language) -> 'done' | 'no-voice' | 'failed' | 'stopped'. */
export function browserOutput() {
  const engine = typeof window !== 'undefined' ? window.speechSynthesis : undefined
  let stopSpeaking = null, voicesReady = null
  // Chromium has an empty list until the first voiceschanged.
  const voices = () => voicesReady ||= new Promise(resolve => {
    const now = engine.getVoices()
    if (now.length) return resolve(now)
    const finish = () => { clearTimeout(timer); engine.removeEventListener?.('voiceschanged', finish); resolve(engine.getVoices()) }
    const timer = setTimeout(finish, 1500)
    engine.addEventListener?.('voiceschanged', finish)
  }).then(list => { if (!list.length) voicesReady = null; return list })
  return {
    // Phones speak only after speech was asked for inside a tap.
    prepare() {
      if (!engine) return
      const silent = new SpeechSynthesisUtterance(' ')
      silent.volume = 0
      engine.cancel()
      engine.speak(silent)
      void voices()
    },
    stop() { stopSpeaking?.(); engine?.cancel() },
    async speak(sentences, language, onSentence) {
      if (!engine) return 'no-voice'
      this.stop()
      let stopped = false
      stopSpeaking = () => { stopped = true }
      const voice = pickVoice(await voices(), language, navigator.languages)
      if (stopped) return 'stopped'
      if (!voice) return 'no-voice'
      for (const [index, sentence] of sentences.entries()) {
        onSentence?.(index)
        const result = await new Promise(resolve => {
          // An engine that gives up says nothing at all in some browsers. Ten characters a second is
          // slower than any voice speaks.
          const timer = setTimeout(() => resolve('failed'), 5000 + sentence.length * 150)
          const end = value => { clearTimeout(timer); resolve(value) }
          stopSpeaking = () => { stopped = true; end('stopped') }
          try {
            const utterance = new SpeechSynthesisUtterance(sentence)
            utterance.voice = voice
            utterance.lang = voice.lang
            utterance.onend = () => end('done')
            utterance.onerror = () => end('failed')
            engine.speak(utterance)
          } catch { end('failed') }
        })
        if (stopped) return 'stopped'
        if (result === 'failed') { engine.cancel(); return 'failed' }
      }
      return 'done'
    }
  }
}
