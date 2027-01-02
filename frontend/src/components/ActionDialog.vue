<script setup>
import { projectColors as colors } from '../lib/theme.js'
import { nextTick, onBeforeUnmount, ref, shallowRef, useId } from 'vue'

const id = useId()
const dialog = ref(null)
const input = ref(null)
const cancel = ref(null)
const options = shallowRef(null)
const value = ref('')
const error = ref('')
const busy = ref(false)
let opener
let resolve
function open(settings) {
  if (options.value) return Promise.resolve(false)
  const active = document.activeElement
  // Menu items disappear on click. Return to the button that opened the menu.
  opener = active?.closest('[data-session-menu]')?.querySelector('.menu-btn') || active
  options.value = settings
  value.value = settings.initial ?? ''
  error.value = ''
  const result = new Promise(done => { resolve = done })
  nextTick(() => {
    if (!dialog.value) return
    dialog.value.showModal()
    if (settings.field === 'color') {
      const colors = dialog.value.querySelector('.colors')
      ;(colors.querySelector('[aria-pressed=true]') || colors.querySelector('button')).focus()
    } else if (input.value) input.value.select()
    else cancel.value.focus()
  })
  return result
}
function close(accepted = false) {
  if (!options.value || busy.value) return
  const destination = accepted && options.value.focusAfter
  dialog.value?.close()
  options.value = null
  resolve?.(accepted)
  if (destination) {
    for (const target of document.querySelectorAll(destination)) {
      target.focus()
      if (document.activeElement === target) return
    }
  }
  opener?.focus()
  if (document.activeElement === document.body) document.querySelector('[data-navigation-toggle]')?.focus()
}
function closed(event) {
  if (event.target !== dialog.value || !options.value || dialog.value.open) return
  // Repeated dismissals can close a native dialog even after cancel was prevented.
  if (busy.value || error.value) dialog.value.showModal()
  else close()
}
async function submit() {
  if (busy.value || !options.value) return
  const text = value.value.trim()
  const { field, run } = options.value
  if (field === 'name' && !text) error.value = 'Enter a project name.'
  else if (field === 'color' && text && !/^#[0-9a-f]{6}$/i.test(text)) error.value = 'Use # followed by six hexadecimal digits.'
  else error.value = ''
  if (error.value) { input.value.focus(); return }
  busy.value = true
  try {
    await run?.(text)
  } catch (e) {
    error.value = e?.message || String(e)
  } finally { busy.value = false }
  if (!error.value) close(true)
  else await nextTick(() => (input.value || cancel.value)?.focus())
}
onBeforeUnmount(() => { resolve?.(false) })
defineExpose({ open })
</script>

<template>
  <dialog v-if="options" ref="dialog" :aria-labelledby="id" :aria-describedby="options.message ? id + '-message' : undefined"
    @cancel.prevent="close()" @close="closed" @keydown.stop @keydown.esc.prevent="close()">
    <form @submit.prevent.stop="submit">
      <h2 :id="id">{{ options.title }}</h2>
      <p v-if="options.message" :id="id + '-message'">{{ options.message }}</p>
      <label v-if="options.field === 'name'">Project name
        <input ref="input" v-model="value" maxlength="80" :disabled="busy" autofocus />
      </label>
      <template v-if="options.field === 'color'">
        <div class="colors" role="group" aria-label="Project colors">
          <button v-for="[name, hex] in colors" :key="hex" type="button" :disabled="busy"
            :aria-pressed="value.toLowerCase() === hex" @click="value = hex">
            <span :style="{ backgroundColor: hex }" aria-hidden="true">{{ value.toLowerCase() === hex ? '✓' : '' }}</span>{{ name }}
          </button>
          <button type="button" :aria-pressed="!value" :disabled="busy" @click="value = ''">{{ value ? 'Clear' : '✓ Clear' }}</button>
        </div>
        <label>Custom color<input ref="input" v-model="value" :disabled="busy" :placeholder="colors[0][1]" /></label>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button ref="cancel" type="button" :disabled="busy" :autofocus="!options.field" @click="close()">{{ options.cancel || 'Cancel' }}</button>
        <button type="submit" :class="options.danger ? 'danger' : 'primary'" :disabled="busy">{{ options.action }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
dialog { box-sizing: border-box; width: min(520px, calc(100vw - 32px)); padding: 24px; color: var(--text); background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); overflow-wrap: anywhere; }
dialog::backdrop { background: var(--overlay); }
form, label { display: grid; gap: 16px; }
label { gap: 8px; }
h2, p { margin: 0; }
input { min-width: 0; width: 100%; box-sizing: border-box; font-size: 16px; }
.colors, .actions { display: flex; flex-wrap: wrap; gap: 8px; }
.actions { justify-content: flex-end; }
.colors button { display: flex; gap: 8px; align-items: center; }
.colors span { width: 1.5em; height: 1.5em; border-radius: 50%; color: var(--on-project-marker); }
[aria-pressed=true] { border-color: var(--accent); }
[role=alert], button.danger { color: var(--danger); }
@media (max-width: 760px), (pointer: coarse) { button, input { min-height: 44px; min-width: 44px; } }
</style>
