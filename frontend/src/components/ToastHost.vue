<script setup>
import { dismissToast, holdToast, releaseToast, toasts } from '../lib/toasts.js'
</script>

<template>
  <!-- An error is announced at once (role=alert); a notice waits for a pause (role=status). -->
  <div class="toast-host" data-toast-host>
    <div v-for="toast in toasts" :key="toast.id" class="toast" :class="`is-${toast.kind}`" data-toast
      :data-toast-kind="toast.kind" :role="toast.kind === 'error' ? 'alert' : 'status'"
      @mouseenter="holdToast(toast.id)" @mouseleave="releaseToast(toast.id)"
      @focusin="holdToast(toast.id)" @focusout="releaseToast(toast.id)">
      <span class="toast-text">{{ toast.text }}</span>
      <button type="button" class="toast-close" aria-label="Dismiss" title="Dismiss" data-toast-close @click="dismissToast(toast.id)">✕</button>
    </div>
  </div>
</template>

<style scoped>
/* Top right, over content rather than controls: since the top bar went (#648) the controls sit in
   the sidebar and in the session bar at the bottom, and the top edge holds only page content.
   Above every pane and popover (the menus are at 60): a toast is the one thing that must not be
   covered by the Files or Browser pane next to it. */
.toast-host { position: fixed; top: calc(12px + env(safe-area-inset-top, 0px)); right: 16px; z-index: 70; display: flex; flex-direction: column; gap: 8px; width: min(420px, calc(100vw - 32px)); pointer-events: none; }
.toast { pointer-events: auto; display: flex; align-items: flex-start; gap: 10px; padding: 10px 10px 10px 14px; border: 1px solid var(--border-2); border-left-width: 3px; border-radius: var(--radius); background: var(--panel); color: var(--text); font-size: 13px; line-height: 1.45; box-shadow: 0 8px 24px color-mix(in srgb, var(--bg) 60%, transparent); }
.toast.is-error { border-left-color: var(--danger); background: color-mix(in srgb, var(--danger) 10%, var(--panel)); }
.toast.is-warn { border-left-color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, var(--panel)); }
.toast.is-ok { border-left-color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, var(--panel)); }
.toast.is-info { border-left-color: var(--accent); }
/* Long server sentences and unbroken tokens wrap instead of widening the toast off-screen. */
.toast-text { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
.toast-close { flex-shrink: 0; width: 24px; height: 24px; padding: 0; border: none; border-radius: 6px; background: none; color: var(--muted); font-size: 12px; }
.toast-close:hover, .toast-close:focus-visible { background: var(--hover); color: var(--text); }
/* Touch: 44 px to hit, with the same look. It grows by the message's padding and the gap to the text, no further, so it
   covers neither the text nor the message above or below. */
@media (pointer: coarse) {
  .toast-close { position: relative; }
  .toast-close::after { content: ''; position: absolute; inset: -10px; }
}
</style>
