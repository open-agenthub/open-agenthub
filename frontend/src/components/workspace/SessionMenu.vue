<script setup>
// The "⋯" menu of the session bar (#551): everything a person reaches for now and then, so the bar
// itself keeps only what is used all the time. A disclosure (button + panel) rather than an ARIA
// menu, because the panel holds a <select> and a role="menu" may only contain menu items.
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { focusableIn, trapKeydown } from '../../lib/focus-trap.js'

const emit = defineEmits(['open-change'])
const props = defineProps({
  label: { type: String, default: 'Session details and actions' },
  // Shown as a dot on the button: something in the menu wants attention (open messages, an
  // outdated image) and would otherwise be invisible behind a closed menu.
  attention: { type: String, default: '' },
  // 'up' where the bar sits at the bottom of the view (#648), else the panel would open off screen;
  // 'up-start' the same from the left edge, for the account at the foot of the sidebar (#783).
  placement: { type: String, default: 'down' }
})
const opensUp = ref(false)
const open = ref(false)
const root = ref(null)
const button = ref(null)
const panel = ref(null)
const panelId = `session-menu-${Math.random().toString(36).slice(2, 10)}`

// One list for entry, the arrow keys and Tab: what is rendered and enabled right now. Which items
// that is depends on the width (phone-only Pause/Share) and the role (a Viewer's menu may hold
// details only, and then the labelled panel itself takes focus).
const focusable = () => focusableIn(panel.value)

async function toggle() {
  // The sidebar and the session pages clip overflow. A menu on their last visible row needs to open
  // back into the list.
  if (!open.value && props.placement === 'sidebar') {
    const bounds = root.value.closest('.side-sessions, [data-menu-bounds]')?.getBoundingClientRect()
    const trigger = button.value.getBoundingClientRect()
    opensUp.value = bounds && trigger.top - bounds.top > bounds.bottom - trigger.bottom
  }
  open.value = !open.value
  if (open.value) { await nextTick(); (focusable()[0] || panel.value)?.focus() }
}
function close({ refocus = false } = {}) {
  if (!open.value) return
  open.value = false
  if (refocus) button.value?.focus()
}
function onKeydown(event) {
  // A closed menu leaves Escape to what it sits in: swallowed here, it kept the phone's drawer open
  // whenever the focus was on one of its ⋯ buttons.
  if (event.key === 'Escape') { if (!open.value) return; event.stopPropagation(); close({ refocus: true }); return }
  // Tab stays in the open panel (#648), as in the bar's other popovers; it closes with Escape.
  if (event.key === 'Tab' && open.value && panel.value?.contains(event.target)) { trapKeydown(event, panel.value, () => close({ refocus: true })); return }
  if (!open.value || !panel.value?.contains(event.target)) return
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  // A long log in the panel (the startup failure) scrolls with the arrow keys once focused.
  if (event.target?.closest?.('[data-menu-scrolls]')) return
  // A select keeps its arrow keys: they change its value.
  if (event.target?.tagName === 'SELECT') return
  const items = focusable()
  if (!items.length) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement)
  const next = event.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length
  items[next].focus()
}
// A click outside or focus leaving the menu closes it; an open panel left behind would cover the
// conversation after the person has moved on.
function onPointerDown(event) { if (!root.value?.contains(event.target)) close() }
function onFocusOut(event) { if (event.relatedTarget && !root.value?.contains(event.relatedTarget)) close() }
watch(open, value => {
  emit('open-change', value)
  if (value) document.addEventListener('pointerdown', onPointerDown, true)
  else document.removeEventListener('pointerdown', onPointerDown, true)
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', onPointerDown, true))
// Something outside the menu can point into it: the stopped notice's "View details" opens the
// problems panel that now holds the startup failure (#684).
function openPanel() { if (!open.value) toggle() }
defineExpose({ close, open: openPanel, focus: () => button.value?.focus({ preventScroll: true }) })
</script>

<template>
  <div ref="root" class="session-menu" data-session-menu @keydown="onKeydown" @focusout="onFocusOut">
    <button ref="button" type="button" class="menu-btn" :data-session-menu-toggle="$slots.trigger ? null : ''" :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="panelId" :aria-label="attention ? `${label} — ${attention}` : label"
      :title="attention || label" @click="toggle">
      <slot name="trigger"><span aria-hidden="true">⋯</span></slot><span v-if="attention" class="attention" data-session-menu-attention aria-hidden="true"></span>
    </button>
    <!-- v-show, not v-if: the items keep their state and the components inside (the account
         picker, the outdated-image action) stay mounted while the menu is closed. -->
    <div v-show="open" :id="panelId" ref="panel" class="panel" :class="[placement, { up: opensUp }]" role="group" :aria-label="label" tabindex="-1" data-session-menu-panel
      @click="$event.target.closest('[data-menu-closes]') && close()">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.session-menu { position: relative; display: inline-flex; flex-shrink: 0; }
.menu-btn { position: relative; width: 32px; height: 30px; padding: 0; border-radius: 9px; font-size: 18px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; }
.menu-btn[aria-expanded='true'] { background: var(--border-2); color: var(--strong); }
.attention { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 2px var(--bg); }
.panel { position: absolute; top: calc(100% + 8px); right: 0; z-index: 60; width: max-content; min-width: 200px; max-width: min(320px, calc(100vw - 32px)); max-height: 70vh; overflow-y: auto;
  display: flex; flex-direction: column; gap: 2px; padding: 6px; background: var(--panel); border: 1px solid var(--border-3); border-radius: var(--radius-lg); box-shadow: 0 16px 48px var(--shadow-lg); }
.panel.up, .panel.up-start { top: auto; bottom: calc(100% + 8px); }
.panel.up-start { right: auto; left: 0; }
.panel:focus { outline: none; }
.panel:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
