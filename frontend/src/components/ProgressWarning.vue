<script setup>
import { ref } from 'vue'
import { trapKeydown } from '../lib/focus-trap.js'

const dialog = ref(null)
const action = ref('')
let answer
const reason = ref('')
function ask(label, detail = '') {
  if (answer) return false
  action.value = label
  reason.value = detail
  dialog.value.showModal()
  return new Promise(resolve => { answer = resolve })
}
function finish(proceed) {
  dialog.value.close()
  answer(proceed)
  answer = null
}
// Without an action there is nothing to decide: the pause failed, and `detail` says why.
// Convert is offered only for a run that has ended, so there is nothing to keep running.
defineExpose({ ask })
</script>

<template>
  <dialog ref="dialog" aria-labelledby="progress-title" aria-describedby="progress-detail"
    @cancel.prevent="finish(false)" @keydown="trapKeydown($event, dialog, () => finish(false))" @pointerdown.stop>
    <h3 id="progress-title">{{ action ? 'Recent progress may not be saved' : 'The session was not paused' }}</h3>
    <p v-if="reason" id="progress-detail">{{ reason }}</p>
    <p v-else id="progress-detail">The latest work is not saved yet: the check before saving found sign-in data or did not finish. Wait a moment and try again. If you go on now, you may lose the work since the last save.</p>
    <div class="actions">
      <button autofocus @click="finish(false)">{{ !action ? 'Close' : action === 'Convert' ? 'Not now' : 'Keep running' }}</button>
      <button v-if="action" class="primary" @click="finish(true)">{{ action }} anyway</button>
    </div>
  </dialog>
</template>

<style scoped>
dialog { width: min(520px, calc(100vw - 32px)); padding: 24px; color: var(--text); background: var(--panel); border: 1px solid var(--border-2); border-radius: var(--radius-lg); }
dialog::backdrop { background: var(--overlay); }
h3 { margin-top: 0; }
p { line-height: 1.5; }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
@media (max-width: 640px), (pointer: coarse) {
  button { min-height: 44px; min-width: 44px; }
}
</style>
