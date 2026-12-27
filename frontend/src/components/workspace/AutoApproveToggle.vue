<script setup>
// Auto approve as a state in the composer bar (#579). It replaced a banner across the session that
// took two lines for as long as the flag was on; the flag is a security state, so the badge stays
// in sight whenever it is on, in the warning colour, and switching it on asks first with the same
// words the banner used, root warning included. Switching it off is the safe direction and asks
// nothing.
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { AUTO_APPROVE_QUESTION, autoApproveWarning } from '../../lib/auto-approve.js'

const props = defineProps({
  on: Boolean,
  busy: Boolean,
  runAsRoot: Boolean,
  // Only a manager may change the flag; anyone else sees the badge while it is on.
  canToggle: Boolean,
  // 'up' at the composer and the session bar, 'inline' in the ⋯ menu's scrolling panel (#712).
  placement: { type: String, default: 'up' }
})
const emit = defineEmits(['toggle'])
// The state reads from the shape and the words, not from the colour alone.
const SHIELD = 'M9 2 3.5 4v4.5c0 3.600 2.300 6.200 5.500 7.500 3.200-1.300 5.500-3.900 5.500-7.500V4z'
const OPEN_SHIELD = SHIELD + 'M9 5.500v3.500M9 11.700v.1'
const confirming = ref(false)
const root = ref(null)
const confirmButton = ref(null)
const warning = computed(() => autoApproveWarning(props.runAsRoot))
const title = computed(() => props.on
  ? `Auto approve is on — tools run without asking. ${warning.value}${props.canToggle ? ' Click to turn it off.' : ''}`
  : 'Asks before using a tool you have not allowed.')

async function click() {
  if (!props.canToggle || props.busy) return
  if (props.on) { emit('toggle', false); return }
  confirming.value = !confirming.value
  if (confirming.value) { await nextTick(); confirmButton.value?.focus() }
}
function confirm() { confirming.value = false; emit('toggle', true) }
function onKey(event) { if (event.key === 'Escape' && confirming.value) confirming.value = false }
function onOutside(event) { if (confirming.value && root.value && !root.value.contains(event.target)) confirming.value = false }
onMounted(() => { document.addEventListener('pointerdown', onOutside); document.addEventListener('keydown', onKey) })
onBeforeUnmount(() => { document.removeEventListener('pointerdown', onOutside); document.removeEventListener('keydown', onKey) })
</script>

<template>
  <div v-if="canToggle || on" ref="root" class="auto-approve" :class="{ on, inline: placement === 'inline' }" data-auto-approve-state :data-on="on ? 'true' : 'false'">
    <button v-if="canToggle" type="button" class="badge" data-auto-approve-toggle :aria-pressed="on ? 'true' : 'false'"
      :aria-expanded="on ? undefined : (confirming ? 'true' : 'false')" :disabled="busy" :title="title" @click="click">
      <svg class="mark" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="on ? OPEN_SHIELD : SHIELD" /></svg><span class="text">{{ on ? 'Auto-approve on' : 'Asks first' }}</span><span class="short" aria-hidden="true">{{ on ? 'Auto' : 'Asks' }}</span>
    </button>
    <span v-else class="badge" :title="title" data-auto-approve-badge>
      <svg class="mark" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="OPEN_SHIELD" /></svg><span class="text">Auto-approve on</span><span class="short" aria-hidden="true">Auto</span>
    </span>
    <div v-if="confirming" class="confirm" :class="placement" role="dialog" aria-label="Turn on auto approve" data-auto-approve-confirm>
      <strong>{{ AUTO_APPROVE_QUESTION }}</strong>
      <p :class="{ root: runAsRoot }">{{ warning }}</p>
      <div class="actions">
        <button ref="confirmButton" type="button" class="danger" data-auto-approve-confirm-on @click="confirm">Turn on</button>
        <button type="button" data-auto-approve-confirm-cancel @click="confirming = false">Cancel</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.auto-approve { position: relative; display: inline-flex; flex: none; }
.badge { display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border: 1px solid var(--border-2); border-radius: 8px; background: none; color: var(--muted-3); font-size: 11px; white-space: nowrap; }
.on .badge { border-color: var(--warn); background: var(--warn-fill); color: var(--warn); font-weight: 700; }
.mark { flex: none; }
/* A narrow parent (the phone composer, the terminal key row) shows "Auto" and keeps the full words
   as the accessible name; a bare ⚠ said nothing (council S5). */
.short { display: none; }
.confirm { position: absolute; z-index: 30; bottom: calc(100% + 6px); left: 0; width: min(340px, calc(100vw - 32px)); padding: 12px; border: 1px solid var(--warn); border-radius: 12px; background: var(--panel); box-shadow: 0 8px 28px var(--shadow-lg); font-size: 12px; color: var(--text); }
.confirm.down { bottom: auto; top: calc(100% + 6px); left: auto; right: 0; }
.confirm p { margin: 6px 0 10px; line-height: 1.5; color: var(--muted); }
.confirm p.root { color: var(--warn); }
.actions { display: flex; gap: 6px; }
.actions button { padding: 5px 10px; font-size: 12px; border-radius: 8px; }
.actions .danger { color: var(--warn); border-color: var(--warn); }
@media (max-width: 640px) { .confirm { position: fixed; bottom: 12px; left: 16px; right: 16px; width: auto; } }
.auto-approve.inline { flex-direction: column; align-items: flex-start; }
.confirm.inline { position: static; width: auto; margin-top: 6px; box-shadow: none; }
/* Turn on and Cancel sit 6 px apart; on a touch screen each reserves the whole touch target. */
@media (pointer: coarse) { .actions button { min-height: var(--composer-hit, 44px); min-width: var(--composer-hit, 44px); } }
</style>
