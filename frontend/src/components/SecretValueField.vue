<script setup>
// The value control of every secret form (#758). An environment variable stays a one-line
// password input; a file gets a masked monospace textarea, because a key or config file is
// several lines and a password input silently drops every line break.
import { computed, nextTick, ref, useAttrs } from 'vue'
import { MAX_SECRET_BYTES, SHORT_SECRET_NOTE, formatSecretSize, isShortSecret, secretValueBytes } from '../lib/secrets.js'

defineOptions({ inheritAttrs: false })
const props = defineProps({ id: String, delivery: String, disabled: Boolean })
const attrs = useAttrs()
const value = defineModel({ type: String, default: '' })

const field = ref(null)
const picker = ref(null)
const shown = ref(false)
const loadError = ref('')
const file = computed(() => props.delivery === 'file')
const bytes = computed(() => secretValueBytes(value.value))
const lines = computed(() => value.value ? value.value.split(/\r\n|\r|\n/).length - (/(\r\n|\r|\n)$/.test(value.value) ? 1 : 0) : 0)
const tooLarge = computed(() => bytes.value > MAX_SECRET_BYTES)
// A note, not an error: a short PIN is still a valid value.
const short = computed(() => props.delivery === 'browser' && isShortSecret(value.value))
const hasBreak = computed(() => /[\r\n]/.test(value.value))

defineExpose({ focus: () => field.value?.focus() })

// The textarea's own paste would do for LF text, but its value normalises CRLF to LF, and a
// Windows-edited file then reaches the session with different bytes than the owner pasted. The
// model takes the clipboard text as it is; the textarea only displays it.
function pasteFile(event) {
  const text = event.clipboardData?.getData('text/plain')
  if (!text) return
  event.preventDefault()
  const el = event.target
  const start = el.selectionStart ?? value.value.length
  const end = el.selectionEnd ?? start
  // selectionStart counts the normalised display, which has one character less per CRLF before it.
  const offset = n => { let i = 0, seen = 0; while (seen < n && i < value.value.length) { i += value.value.startsWith('\r\n', i) ? 2 : 1; seen++ } return i }
  const from = offset(start), to = offset(end)
  value.value = value.value.slice(0, from) + text + value.value.slice(to)
  loadError.value = ''
  nextTick(() => {
    const caret = start + text.replace(/\r\n/g, '\n').length
    el.setSelectionRange?.(caret, caret)
  })
}

// A password input strips line breaks. Keep a pasted multi-line environment value intact and
// show only a placeholder.
function pasteEnv(event) {
  const text = event.clipboardData?.getData('text/plain')
  if (text && /[\r\n]/.test(text)) {
    event.preventDefault()
    value.value = text
  }
}

// While masked the field behaves like a password input: copying it out would hand the value to
// the clipboard history without the owner having seen what they copied.
function guardCopy(event) { if (!shown.value) event.preventDefault() }

// Read locally with a strict decoder: the value travels as a JSON string, and a lenient one would
// turn a binary file into replacement characters that no longer match the file on disk.
async function load(event) {
  const chosen = event.target.files?.[0]
  event.target.value = ''
  if (!chosen) return
  loadError.value = ''
  if (chosen.size > MAX_SECRET_BYTES) {
    loadError.value = `${chosen.name} is ${formatSecretSize(chosen.size)}; a secret is limited to ${formatSecretSize(MAX_SECRET_BYTES)}.`
    return
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await chosen.arrayBuffer())
  } catch {
    loadError.value = `${chosen.name} is not UTF-8 text. Store a binary file base64-encoded and decode it in the session.`
    return
  }
  if (text.includes('\0')) {
    loadError.value = `${chosen.name} contains a NUL character, which a secret cannot hold.`
    return
  }
  if (!text) {
    loadError.value = `${chosen.name} is empty.`
    return
  }
  value.value = text
}
</script>

<template>
  <div v-if="file" class="secret-value">
    <textarea :id="id" ref="field" v-bind="$attrs" :value="value" :class="{ masked: !shown }" :disabled="disabled"
      rows="6" wrap="off" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
      :aria-describedby="[attrs['aria-describedby'], `${id}-meta`].filter(Boolean).join(' ')" placeholder="Paste the file contents, or load the file"
      @input="value = $event.target.value" @paste="pasteFile" @copy="guardCopy" @cut="guardCopy"></textarea>
    <div class="bar">
      <button type="button" class="small" :aria-pressed="shown" :aria-controls="id" :disabled="disabled"
        data-secret-value-toggle @click="shown = !shown">{{ shown ? 'Hide' : 'Show' }}</button>
      <button type="button" class="small" :disabled="disabled" data-secret-value-load @click="picker?.click()">Load from file…</button>
      <input ref="picker" type="file" class="picker" tabindex="-1" aria-hidden="true" data-secret-value-file @change="load" />
      <span :id="`${id}-meta`" class="meta" :class="{ over: tooLarge }" data-secret-value-size>
        {{ formatSecretSize(bytes) }} of {{ formatSecretSize(MAX_SECRET_BYTES) }}<template v-if="lines"> · {{ lines }} {{ lines === 1 ? 'line' : 'lines' }}</template>
      </span>
    </div>
    <p v-if="tooLarge" class="err" role="alert" data-secret-value-error>Too large: a secret is limited to {{ formatSecretSize(MAX_SECRET_BYTES) }}.</p>
    <p v-else-if="loadError" class="err" role="alert" data-secret-value-error>{{ loadError }}</p>
  </div>
  <div v-else class="secret-value">
  <input :id="id" ref="field" v-bind="$attrs" type="password" :value="hasBreak ? '' : value" :disabled="disabled"
    :placeholder="hasBreak ? 'Multi-line value pasted' : ''" autocomplete="new-password" spellcheck="false"
    :aria-describedby="[attrs['aria-describedby'], short && `${id}-short`].filter(Boolean).join(' ') || undefined"
    @paste="pasteEnv" @input="value = $event.target.value" />
    <p v-if="short" :id="`${id}-short`" class="short" role="status" data-secret-value-short>{{ SHORT_SECRET_NOTE }}</p>
  </div>
</template>

<style scoped>
.secret-value { min-width: 0; }
textarea { display: block; white-space: pre; overflow-x: auto; line-height: 1.45; caret-color: var(--text); }
/* Chromium and Safari draw discs over the real text. Elsewhere the text is made invisible
   instead, which hides the same thing without the property. */
textarea.masked { -webkit-text-security: disc; }
@supports not (-webkit-text-security: disc) {
  textarea.masked { color: transparent; }
}
.bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.small { padding: 4px 10px; font-size: 12px; min-height: 24px; }
.picker { display: none; }
.meta { margin-left: auto; color: var(--muted-3); font-size: 12px; font-variant-numeric: tabular-nums; }
.meta.over { color: var(--danger); }
.short { margin: 6px 0 0; font-size: 13px; line-height: 1.5; }
.err { margin: 6px 0 0; color: var(--danger); font-size: 12px; }
@media (max-width: 760px) {
  .small, input:not(.picker) { min-height: 44px; }
}
</style>
