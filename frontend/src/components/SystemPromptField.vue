<script setup>
import { computed, ref, useId, watch } from 'vue'
import { SYSTEM_PROMPT_MAX, withRules } from '../lib/new-task.js'

// The cap exists because the text travels as a pod environment variable; enforcing it here turns a
// 400 after submit into a counter.
const id = useId()

const props = defineProps({
  modelValue: { type: String, default: '' },
  // A scheduled session's CronJob carries the prompt in its pod template, so the backend
  // rejects a change; the field stays visible so the rules are not hidden, just not editable.
  readonly: { type: Boolean, default: false },
  readonlyHint: { type: String, default: '' },
  // Sentences the page adds when it sends the text (the New task rules). They count, too: without them
  // a full field looked fine here and was refused by the hub.
  added: { type: String, default: '' }
})
defineEmits(['update:modelValue'])

const length = computed(() => props.added ? withRules(props.modelValue, props.added).length : (props.modelValue || '').length)
const left = computed(() => SYSTEM_PROMPT_MAX - length.value)
// No maxlength: it cut a long paste without a word, and the agent got half of the rules. The forms
// refuse to save instead (systemPromptError).
const nearCap = computed(() => length.value >= SYSTEM_PROMPT_MAX * 0.9)

// Closed, because most tasks need none; open when there is something to read. It follows a text that
// arrives later, and never closes over what is being typed.
const open = ref(!!props.modelValue)
watch(() => props.modelValue, text => { if (text) open.value = true })
</script>

<template>
  <details class="field" :open="open" data-system-prompt-section @toggle="open = $event.target.open">
    <summary>System prompt <span class="dim">— standing rules for this session, optional</span></summary>
    <textarea :id="id" aria-label="System prompt" :value="modelValue" data-system-prompt class="prompt" :aria-invalid="left < 0 ? 'true' : undefined" :aria-describedby="id + '-count'" :readonly="readonly"
      placeholder="e.g. You review, you do not commit. Answer in short bullet points."
      @input="$emit('update:modelValue', $event.target.value)"></textarea>
    <div class="meta">
      <small class="hint">{{ readonly && readonlyHint ? readonlyHint : 'Appended to the agent’s own instructions; applies on the next start or resume.' }}</small>
      <small :id="id + '-count'" class="count" :class="{ near: nearCap, over: left < 0 }" data-system-prompt-count>{{ length.toLocaleString() }} / {{ SYSTEM_PROMPT_MAX.toLocaleString() }}{{ added ? ' with the rules' : '' }}{{ left < 0 ? ` · ${(-left).toLocaleString()} too many` : added ? ` · ${left.toLocaleString()} left` : '' }}</small>
    </div>
  </details>
</template>

<style scoped>
summary { min-height: 32px; color: var(--strong); font-size: 14px; font-weight: 600; line-height: 32px; cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; line-height: 44px; } }
.prompt { font-family: var(--ui); font-size: 14px; min-height: 90px; }
.prompt[readonly] { color: var(--muted-2); cursor: default; }
.meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; margin-top: 6px; }
.hint { flex: 1 1 240px; color: var(--muted-3); font-size: 12px; }
.count { min-width: 0; overflow-wrap: anywhere; color: var(--faint); font-family: var(--mono); font-size: 11px; }
.count.near { color: var(--warn); }
.count.over { color: var(--danger); font-weight: 700; }
.prompt[aria-invalid] { border-color: var(--danger); }
.dim { color: var(--faint); font-weight: 400; }
</style>
