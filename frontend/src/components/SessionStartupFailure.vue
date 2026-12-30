<script setup>
import { onBeforeUnmount, ref } from 'vue'

const props = defineProps({
  reason: { type: String, required: true },
  // False while its pod still tries: the hub stores that reason too.
  failed: { type: Boolean, default: false },
  // In the session's ⚠ problems panel (#684), which draws its own entry frame.
  compact: { type: Boolean, default: false }
})
const copied = ref(false)
const error = ref('')
let timer
async function copy() {
  error.value = ''
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable')
    await navigator.clipboard.writeText(props.reason)
    copied.value = true
    clearTimeout(timer)
    timer = setTimeout(() => { copied.value = false }, 2000)
  } catch { error.value = 'Could not copy. Select the text to copy it.' }
}
onBeforeUnmount(() => clearTimeout(timer))
</script>
<template>
  <section class="startup-failure" :class="{ compact }" role="status" aria-labelledby="startup-failure-title">
    <header>
      <strong id="startup-failure-title">{{ failed ? 'Session has failed' : 'Session cannot start' }}</strong>
      <button type="button" class="ghost" data-session-failure-copy :disabled="copied" @click="copy">{{ copied ? 'Copied' : 'Copy' }}</button>
      <span v-if="error" class="copy-error">{{ error }}</span>
    </header>
    <!-- Diagnostics are clone output, admission messages and pod events: line breaks and
         indentation carry meaning there, so the text keeps them and scrolls instead of being
         reflowed into the narrow sidebar row where it used to wrap over a dozen lines. -->
    <pre data-session-failure data-menu-scrolls tabindex="0">{{ reason }}</pre>
  </section>
</template>
<style scoped>
.startup-failure { flex: none; margin: 12px 16px 0; border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); border-radius: var(--radius); background: color-mix(in srgb, var(--danger) 6%, transparent); }
header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 8px 8px 12px; border-bottom: 1px solid color-mix(in srgb, var(--danger) 20%, transparent); }
strong { color: var(--danger); font-size: 13px; }
header button { margin-left: auto; font-size: 12px; }
.compact { margin: 0; border: none; background: none; }
.compact header { padding: 0 0 4px; border-bottom: none; }
.compact header button { min-height: 24px; }
@media (pointer: coarse) { .compact header button { min-height: 44px; } }
.compact pre { padding: 6px 0 0; max-height: 30vh; }
.copy-error { flex-basis: 100%; color: var(--danger); font-size: 11px; }
/* The mono face draws != as a single ≠ glyph; someone retyping a flag from the diagnostic must see the characters that are there. */
pre { margin: 0; padding: 10px 12px; max-height: 40vh; overflow: auto; font: 12px/1.5 var(--mono); font-variant-ligatures: none; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
</style>
