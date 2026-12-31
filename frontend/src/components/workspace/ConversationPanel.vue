<script setup>
// What conversation mode does right now, in the composer's place (docs/conversation-mode.md).
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { languageName } from '../../lib/speech/conversation.js'
import { primary } from '../../lib/speech/text.js'
import { DESTINATION } from '../../lib/speech/order.js'

const props = defineProps({ conversation: { type: Object, required: true }, sources: { type: Array, required: true }, canStopAgent: Boolean })
const emit = defineEmits(['attention', 'left'])
const state = props.conversation.state
const panel = ref(null)
const main = ref(null)

const LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl']
const languages = computed(() => [...new Set([state.language, ...(navigator.languages || []), ...LANGUAGES])]
  .filter((language, index, all) => all.findIndex(other => primary(other) === primary(language)) === index)
  .map(value => ({ value, name: languageName(value) })))

const label = computed(() => ({
  notice: 'Conversation mode', opening: 'Opening the microphone…', listening: 'Listening', transcribing: 'Writing down what you said…',
  confirm: state.left === null ? 'Send this?' : `Sending in ${state.left} s`, sending: 'Sending…', working: 'The agent is working',
  attention: 'The agent needs you', speaking: 'Reading the answer', paused: 'Paused'
})[state.phase] || '')
// What a screen reader hears: once per state, without the seconds, which would talk over themselves. After
// the render, when the state has settled: read while it changed, it said "Send it?" over a countdown.
const announcement = ref('')
const counting = computed(() => state.left !== null)
watch([() => state.on, () => state.phase, () => state.note, counting], ([on, phase], [, before]) => {
  announcement.value = !on ? state.note
    : phase !== 'confirm' ? [label.value, ['paused', 'opening', 'listening'].includes(phase) ? state.note : ''].filter(Boolean).join('. ')
    // The words were just read out; only what changed is said.
    : before === 'confirm' ? 'The countdown stopped. Nothing is sent until you select Send now.'
    : `You said: ${state.text}. ${counting.value ? `It is sent in ${state.left} seconds. Press any key here to stop that.` : 'Select Send now to send it.'}`
}, { flush: 'post', immediate: true })

// One main button that stays in the page while its words change, so the keyboard keeps its place.
const action = computed(() => ({
  notice: ['Start', props.conversation.accept], listening: ['Done speaking', props.conversation.finish],
  confirm: ['Send now', props.conversation.submit], working: ['Speak now', props.conversation.listen],
  attention: ['Show it', () => emit('attention')], speaking: ['Interrupt and speak', props.conversation.listen],
  paused: ['Continue', props.conversation.resume]
})[state.phase] || null)
const shownText = computed(() => state.phase === 'speaking' ? state.spoken : ['attention', 'paused'].includes(state.phase) ? '' : state.text)

function key(event) {
  if (event.key === 'Escape') { event.preventDefault(); props.conversation.stop() }
  else props.conversation.hold()
}
// Mounted by the first start.
onMounted(() => { if (state.on) main.value?.focus() })
watch(() => state.on, async on => {
  const inside = panel.value?.contains(document.activeElement)
  await nextTick()
  if (on) main.value?.focus()
  else if (inside) emit('left')
}, { flush: 'pre' })
</script>
<template>
  <div class="conversation-mode" :class="{ on: state.on }" data-conversation-mode :data-phase="state.phase">
    <p class="visually-hidden" role="status" data-conversation-status>{{ announcement }}</p>
    <section v-if="state.on" ref="panel" class="conversation-card" aria-label="Conversation mode"
      @keydown="key" @pointerdown="conversation.hold" @focusin="conversation.hold">
      <div class="head">
        <span class="mark" :class="state.phase" aria-hidden="true"></span>
        <strong aria-hidden="true">{{ label }}</strong>
        <!-- Not "Stop": next to "The agent is working" that reads as stopping the agent. -->
        <button type="button" class="stop" data-conversation-stop :aria-label="state.phase === 'notice' ? undefined : 'End conversation mode'" @click="conversation.stop()">{{ state.phase === 'notice' ? 'Cancel' : 'End conversation' }}</button>
      </div>
      <div v-if="state.phase === 'notice'" class="body">
        <p>You speak, the agent answers, and its answer is read aloud. After a pause your words are sent.</p>
        <p v-if="sources[0] === 'browser'"><strong>Your voice</strong> is processed by your browser’s speech service, which may send it to the browser vendor.
          <template v-if="sources.includes('hub')">If that does not work, it goes through this hub to the transcription service your administrator chose, which may be external.</template></p>
        <p v-else><strong>Your voice</strong> goes through this hub to the transcription service your administrator chose. It may be external.</p>
        <p><strong>Answers</strong> are spoken by a voice on this device. Their text is sent to no speech service. Everything in an answer is read, also confidential text: mind who is listening.</p>
      </div>
      <div v-else class="body live">
        <p v-if="shownText" class="said" dir="auto" data-conversation-text>{{ shownText }}</p>
        <p v-if="state.note" class="note" data-conversation-note>{{ state.note }}</p>
        <p v-if="!shownText && !state.note" class="note">{{ state.phase === 'working' ? 'Its answer is read aloud when it is done.'
          : state.phase === 'attention' ? 'Approvals and questions are answered by hand, never by voice.' : state.phase === 'listening' ? `Pause when you are done. Your voice goes to ${DESTINATION[state.source]}.` : '' }}</p>
      </div>
      <div class="actions">
        <button ref="main" type="button" class="primary" data-conversation-main :aria-disabled="action ? undefined : 'true'" @click="action?.[1]()">{{ action?.[0] || 'One moment…' }}</button>
        <template v-if="state.phase === 'confirm'">
          <button type="button" data-conversation-edit @click="conversation.edit">Edit</button>
          <button type="button" data-conversation-discard @click="conversation.listen">Discard</button>
        </template>
        <!-- The composer and its Stop are away while the mode is on. -->
        <button v-if="canStopAgent && ['working', 'attention'].includes(state.phase)" type="button" class="halt" data-conversation-halt @click="conversation.endTurn">Stop the agent</button>
        <button v-if="state.rest.length && ['opening', 'listening'].includes(state.phase)" type="button" data-conversation-more @click="conversation.readOn">Read on</button>
        <button v-if="state.repeatable && ['opening', 'listening'].includes(state.phase)" type="button" data-conversation-repeat @click="conversation.repeat">Repeat</button>
        <details class="options">
          <summary>Options</summary>
          <div class="option-list">
            <p class="note" data-conversation-destination>Your voice goes to {{ DESTINATION[state.source] }}.</p>
            <label>I speak <select :value="state.language" data-conversation-language @change="conversation.setLanguage($event.target.value)">
              <option v-for="language in languages" :key="language.value" :value="language.value">{{ language.name }}</option></select></label>
            <label><input type="checkbox" :checked="state.manual" data-conversation-manual @change="conversation.setManual($event.target.checked)"> Send only when I tap</label>
            <label><input type="checkbox" :checked="state.aloud" data-conversation-aloud @change="conversation.setAloud($event.target.checked)"> Read answers aloud</label>
          </div>
        </details>
      </div>
    </section>
    <p v-else-if="state.note" class="ended" data-conversation-ended>{{ state.note }} <button type="button" aria-label="Hide this message" @click="state.note = ''">×</button></p>
  </div>
</template>
<style scoped>
.conversation-mode { width: 100%; max-width: 904px; margin: 0 auto; padding: 0 32px; box-sizing: border-box; }
.conversation-mode.on { padding-block: 6px 10px; }
.conversation-card { padding: 12px 14px; border-radius: 22px; background: var(--panel-2); display: flex; flex-direction: column; gap: 8px; }
.head { display: flex; align-items: center; gap: 10px; }
.head strong { flex: 1; min-width: 0; color: var(--strong); font-size: 15px; font-variant-numeric: tabular-nums; }
.mark { flex: none; width: 12px; height: 12px; border-radius: 50%; background: var(--border-2); }
.mark:is(.listening, .speaking) { background: var(--accent); }
.mark:is(.attention, .confirm) { background: var(--warn); }
@media (prefers-reduced-motion: no-preference) { .mark:is(.listening, .speaking) { animation: conversation-mark 1.6s ease-in-out infinite; } }
@keyframes conversation-mark { 50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 25%, transparent); } }
.stop { flex: none; }
.halt { color: var(--danger-strong, var(--danger)); }
/* One height for every state, so the buttons stay where the thumb is. */
.body.live { min-height: 48px; max-height: min(30dvh, 168px); overflow-y: auto; }
.body p { margin: 0; line-height: 1.5; font-size: 14px; }
.body p + p { margin-top: 6px; }
.body .said { font-size: 16px; color: var(--text); overflow-wrap: anywhere; }
.body .note { color: var(--muted); font-size: 13px; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.conversation-card button { min-height: 36px; padding: 0 14px; font-size: 13px; border-radius: 10px; }
.primary[aria-disabled="true"] { opacity: .55; }
.options { margin-left: auto; font-size: 13px; }
.options[open] { flex-basis: 100%; margin-left: 0; }
.options summary { cursor: pointer; color: var(--muted); min-height: 36px; display: flex; align-items: center; justify-content: flex-end; }
.option-list { display: flex; flex-wrap: wrap; gap: 8px 20px; }
.option-list .note { flex-basis: 100%; margin: 0; color: var(--muted); }
.option-list label { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.ended { margin: 0; padding: 6px 0 0; text-align: center; font-size: 12px; color: var(--muted); }
.ended button { min-width: 24px; min-height: 24px; padding: 0 6px; border: 0; background: transparent; color: inherit; }
.visually-hidden { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (pointer: coarse) {
  .conversation-card button, .options summary, .option-list label { min-height: 44px; }
  .ended button { min-width: 44px; min-height: 44px; }
}
@media (max-width: 640px) { .conversation-mode { padding-inline: 10px; } .conversation-card { padding: 10px 12px; border-radius: 18px; } .actions .primary { flex: 1 1 auto; } }
</style>
