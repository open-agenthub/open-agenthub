<script setup>
import ActionDialog from '../ActionDialog.vue'
import ComposerIconButton from './ComposerIconButton.vue'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../../api.js'
import { config } from '../../auth.js'
import { DESTINATION } from '../../lib/speech/order.js'
import { judge } from '../../lib/speech/judge.js'
import { giveUp, speechSources, switched, SWITCHED_NOTE } from '../../lib/speech/sources.js'

const actionDialog = ref(null)
const props = defineProps({ mode: { type: String, required: true } })
const browser = props.mode === 'browser'
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
// Whether the operator allows a second place when this one does not work.
const several = config.dictationSources.length > 1
const fallback = browser && speechSources.value[0] === 'browser' && speechSources.value.includes('hub')
const notice = browser
  ? "Audio is processed by your browser's speech service and may be sent to the browser vendor’s servers outside this hub." + (fallback ? ' If that does not work, recordings go through this hub to the transcription service chosen by your administrator. It may be external.' : '') + ' Start dictation?'
  : 'Your recording goes through this hub to the transcription service chosen by your administrator. It may be external. Review the text before sending. Start recording?'
const emit = defineEmits(['busy', 'transcript'])
const mime = navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined' &&
  ['audio/webm', 'audio/mp4', 'audio/ogg'].find(type => MediaRecorder.isTypeSupported?.(type))
const policy = document.permissionsPolicy || document.featurePolicy
const unavailable = ref(
  window.isSecureContext === false ? 'Open Workspace over HTTPS to use the microphone.'
    : policy?.allowsFeature?.('microphone') === false ? 'Microphone access is blocked by page policy. Open Workspace directly or contact your administrator.'
    : browser && typeof Recognition !== 'function' ? 'This browser does not support speech recognition. Try another browser.'
    : !browser && !mime ? 'This browser does not support microphone recording.'
    : ''
)
const speechErrors = {
  'not-allowed': 'Microphone access denied. Allow microphone access for this site and browser, then try again.',
  'service-not-allowed': 'This browser blocks its speech service. Check browser settings or use another browser.',
  network: 'The browser could not reach its speech service. Check your connection or try a browser with a working speech service.',
  'audio-capture': 'Could not capture audio. Check that your microphone is connected and available.',
  'no-speech': 'No speech detected. Speak closer to the microphone and try again.',
  'language-not-supported': 'The speech service does not support your browser language. Change it and try again.',
  aborted: 'Speech recognition was interrupted. Try again.'
}
const state = ref('idle')
const message = ref('')
const label = computed(() => {
  if (unavailable.value) return unavailable.value
  if (state.value === 'recording') return 'Stop dictation and transcribe'
  if (state.value !== 'idle') return 'Cancel dictation'
  // Which of two places it is can change while the page is open.
  return several ? `Dictate message. Your voice goes to ${DESTINATION[props.mode]}` : 'Dictate message'
})
let current
function requestStart() {
  // A hub notice must never count as consent to send audio to the browser vendor.
  const key = 'agenthub.dictationNotice.' + props.mode
  try { if (sessionStorage.getItem(key) === 'accepted') return start() } catch {}
  actionDialog.value.open({ title: 'Start dictation?', message: notice, action: 'Start dictation',
    run: () => {
      try {
        sessionStorage.setItem(key, 'accepted')
        // The notice named the fallback too.
        if (fallback) sessionStorage.setItem('agenthub.dictationNotice.hub', 'accepted')
      } catch {}
      // Keep the user gesture for recognition. Permission can take longer than the dialog.
      void start()
    } }).then(accepted => {
      if (!accepted) message.value = 'Dictation needs your consent. Select the microphone to review the notice.'
    })
}

function release(stream) {
  stream?.getTracks().forEach(track => track.stop())
}
function cancel() {
  const run = current
  current = null
  run?.controller.abort()
  try { run?.recognition?.abort() } catch { /* The browser may already have ended capture. */ }
  clearTimeout(run?.timer)
  release(run?.stream)
  state.value = 'idle'
  message.value = ''
  emit('busy', false)
}
function fail(run, reason) {
  if (current !== run) return
  cancel()
  message.value = reason
}
// The browser's attempt is over without words. Whether the next place may be asked is not decided here.
function ended(run, { error = null, timedOut = false } = {}) {
  if (current !== run) return
  const { kind, moves } = judge({ error, timedOut, started: run.started })
  const reason = kind === 'refused' ? speechErrors['not-allowed'] : kind === 'no-device' ? speechErrors['audio-capture']
    : timedOut ? 'Speech recognition did not start. Try again.'
    : speechErrors[error] || (error?.name ? 'Could not start speech recognition. Check your browser’s speech settings.'
      : error ? 'Speech recognition failed. Try again or type your message.'
      : 'Speech recognition ended without a transcript. Try again or check your browser’s speech service.')
  // Over to the next place, whose button replaces this one.
  if (moves && fallback && giveUp('browser')) return cancel()
  if (error === 'service-not-allowed') unavailable.value = reason
  fail(run, reason)
}
function stop() {
  state.value = 'transcribing'
  message.value = 'Transcribing…'
  clearTimeout(current.timer)
  if (current.recognition) {
    const run = current
    run.timer = setTimeout(() => fail(run, 'Speech recognition timed out.'), 15000)
    release(run.stream)
    run.stream = null
    try { run.recognition.stop() } catch { fail(run, 'Could not finish speech recognition. Try again.') }
    return
  }
  if (current.recorder.state !== 'inactive') current.recorder.stop()
  release(current.stream)
}
// Some browsers fail to open their default input even when the site can capture
// a live track. Retry only that failure, once, with the same speech service.
async function retryCapture(run) {
  clearTimeout(run.timer)
  state.value = 'requesting'
  message.value = 'Speech recognition could not open the microphone. Trying site microphone access…'
  run.timer = setTimeout(() => fail(run, 'Microphone access timed out. Check site permissions.'), 30000)
  try {
    run.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (current !== run) return release(run.stream)
    clearTimeout(run.timer)
    const track = run.stream.getAudioTracks()[0]
    if (!track) return fail(run, speechErrors['audio-capture'])
    recognize(run, track)
  } catch (error) {
    fail(run, speechErrors[judge({ error }).kind === 'refused' ? 'not-allowed' : 'audio-capture'])
  }
}
function recognize(run, track) {
  const recognition = run.recognition = new Recognition()
  recognition.lang = navigator.language
  run.timer = setTimeout(() => ended(run, { timedOut: true }), 30000)
  recognition.onstart = () => {
    if (current !== run) return
    run.started = true
    clearTimeout(run.timer)
    state.value = 'recording'
    message.value = 'Listening… Pause to finish or press the microphone.'
    run.timer = setTimeout(stop, 45000)
  }
  recognition.onresult = event => {
    if (current !== run) return
    const words = Array.from(event.results).filter(result => result.isFinal)
      .map(result => result[0].transcript).join(' ').trim()
    if (!words) return
    cancel()
    emit('transcript', words)
  }
  recognition.onerror = event => {
    if (current !== run) return
    if (event.error === 'audio-capture' && !track && navigator.mediaDevices?.getUserMedia && state.value !== 'transcribing') {
      // The failed recognizer still fires end. It must not cancel the retry.
      recognition.onend = recognition.onerror = recognition.onresult = recognition.onstart = null
      run.recognition = null
      return retryCapture(run)
    }
    ended(run, { error: event.error })
  }
  recognition.onend = () => ended(run)
  try { if (track) recognition.start(track); else recognition.start() } catch (error) { ended(run, { error }) }
}
async function toggle() {
  if (state.value === 'recording') return stop()
  if (current) return cancel()
  return requestStart()
}
async function start() {
  const run = current = { controller: new AbortController() }
  state.value = 'requesting'
  message.value = 'Waiting for microphone permission…'
  emit('busy', true)
  try {
    if (browser) return recognize(run)
    run.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    // Permission may arrive after switching sessions or cancelling the prompt.
    if (current !== run) return release(run.stream)
    const recorder = run.recorder = new MediaRecorder(run.stream, { mimeType: mime, audioBitsPerSecond: 64000 })
    const chunks = []
    recorder.ondataavailable = event => chunks.push(event.data)
    recorder.onerror = () => fail(run, 'Recording failed. Check your microphone.')
    recorder.onstop = async () => {
      if (current !== run) return
      if (state.value !== 'transcribing') return fail(run, 'Recording interrupted. Try again.')
      const audio = new Blob(chunks, { type: mime })
      if (!audio.size || audio.size > 1048576) return fail(run, 'Try recording a shorter phrase.')
      try {
        const words = (await api.transcribe(audio, run.controller.signal)).trim()
        if (current !== run) return
        if (!words) return fail(run, 'No speech detected. Try again.')
        cancel()
        emit('transcript', words)
      } catch { fail(run, 'Transcription failed. Try again or type your message.') }
    }
    recorder.start()
    state.value = 'recording'
    message.value = 'Recording up to 45 seconds. Press the microphone to finish.'
    run.timer = setTimeout(stop, 45000)
  } catch (error) {
    fail(run, speechErrors[judge({ error }).kind === 'refused' ? 'not-allowed' : 'audio-capture'])
  }
}
function hide() {
  if (document.hidden && current) cancel()
}
const button = ref(null)
onMounted(() => {
  document.addEventListener('visibilitychange', hide)
  if (browser || !switched.value) return
  message.value = SWITCHED_NOTE
  switched.value = false
  // The button that was pressed is gone, and the focus with it.
  if (document.activeElement === document.body) button.value?.$el?.focus()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', hide)
  cancel()
})
</script>
<template>
  <ComposerIconButton ref="button" class="voice-input" :disabled="!!unavailable" :aria-label="label" :title="label"
    :class="{ recording: state === 'recording' }" @click="toggle" @keydown.esc.prevent="cancel">
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8" />
  </ComposerIconButton>
  <button v-if="state === 'recording'" type="button" @click="cancel">Discard</button>
  <span role="status">{{ unavailable || message }}</span>
  <Teleport to="body"><ActionDialog ref="actionDialog" /></Teleport>
</template>
<style scoped>
.recording { color: var(--danger, var(--danger-strong)); border-color: currentColor; }
span:empty { display: none; }
</style>
