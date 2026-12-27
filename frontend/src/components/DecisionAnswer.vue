<script setup>
// How a person answers a decision request (docs/decision-requests.md), the same wherever one is
// shown: the agent's options as buttons and, unless the agent turned it off, a field for an answer in
// their own words. The parent sends the answer and says when it is busy.
//
//   <DecisionAnswer :options="d.options" :allow-text="d.allowText" :busy="…" shortcuts
//     @answer="body => api.answerDecision(d.id, body)" @leave="…" />
//
// `answer` carries what the API takes: {option: <index>} or {text}. `leave` is Escape in the field.
// `focusText()` is exposed for a list whose own "t" shortcut reaches the selected request.
import { computed, nextTick, ref, useId, watch } from 'vue'

const props = defineProps({
  options: { type: Array, default: () => [] },
  allowText: { type: Boolean, default: false },
  busy: { type: Boolean, default: false },
  // Names the group for a screen reader when several requests are listed.
  question: { type: String, default: '' },
  // Prints the number keys on the options, for a parent that takes them while nothing in here has focus.
  shortcuts: { type: Boolean, default: false }
})
const emit = defineEmits(['answer', 'leave'])

// The backend's DecisionRequestService.MaxText, which refuses a longer answer instead of cutting it.
// Not a maxlength on the field: that cuts a long paste without a word, and the person sends half of it.
const MAX_TEXT = 4000
const text = ref('')
const length = computed(() => text.value.trim().length)
const tooLong = computed(() => length.value > MAX_TEXT)
const limitId = useId()
const count = n => n.toLocaleString('en-US')
const field = ref(null)
const root = ref(null)
let used = null

// Disabling the controls while an answer is on its way drops the focus to the page. When the answer was
// refused they come back, and the person goes on where they were instead of tabbing there again.
watch(() => props.busy, async busy => {
  if (busy) {
    used = root.value?.contains(document.activeElement) ? document.activeElement : null
    return
  }
  await nextTick()
  if (used?.isConnected && document.activeElement === document.body) used.focus({ preventScroll: true })
  used = null
})

function send() {
  const answer = text.value.trim()
  if (answer && !tooLong.value && !props.busy) emit('answer', { text: answer })
}

function focusText() { field.value?.focus() }

function onFieldKey(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    send()
  } else if (event.key === 'Escape' && !event.isComposing) {
    // Otherwise it would also close the drawer or dialog around the request.
    event.preventDefault()
    event.stopPropagation()
    field.value.blur()
    emit('leave')
  }
}

// With an option focused the keys mean this request, whichever one the list has selected. Not on Send:
// a digit there would answer with an option and lose the text just typed. A held key never answers.
function onKey(event) {
  if (!event.target.closest('[data-decision-option]') || event.repeat || event.metaKey || event.ctrlKey || event.altKey || props.busy) return
  const n = /^[1-9]$/.test(event.key) ? Number(event.key) : 0
  if (n && n <= props.options.length) emit('answer', { option: n - 1 })
  else if (event.key === 't' && props.allowText) focusText()
  else return
  event.preventDefault()
  event.stopPropagation()
}

defineExpose({ focusText })
</script>

<template>
  <div ref="root" class="answer-controls" :aria-label="question ? `Answer: ${question}` : 'Answer the agent'" role="group" @keydown="onKey">
    <button v-for="(option, n) in options" :key="n" type="button" :class="{ primary: n === 0 }" :disabled="busy"
      :data-decision-option="n" @click.stop="emit('answer', { option: n })"><kbd v-if="shortcuts && n < 9">{{ n + 1 }}</kbd>{{ option }}</button>
    <form v-if="allowText" @submit.prevent="send">
      <textarea ref="field" v-model="text" rows="1" :disabled="busy" :aria-invalid="tooLong || undefined" :aria-describedby="tooLong ? limitId : undefined" enterkeyhint="send"
        :placeholder="options.length ? 'Answer in your own words…' : 'Type your answer…'"
        :aria-label="options.length ? 'Answer in your own words' : 'Your answer'" data-decision-text @keydown="onFieldKey" />
      <button type="submit" :class="{ primary: !options.length }" :disabled="busy || !length || tooLong">Send</button>
    </form>
    <p v-if="allowText && tooLong" :id="limitId" class="limit" role="alert" data-decision-limit>
      {{ count(length) }} of {{ count(MAX_TEXT) }} characters. Shorten your answer to send it.
    </p>
  </div>
</template>

<style scoped>
/* Options and Send stay on one line while a longer answer grows the field upwards. */
.answer-controls { align-items: flex-end; }
.limit { flex-basis: 100%; margin: 0; font-size: 12px; color: var(--danger); }
textarea[aria-invalid] { border-color: var(--danger); }
kbd { font-family: var(--mono); font-size: 10px; opacity: .65; border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; }
</style>
