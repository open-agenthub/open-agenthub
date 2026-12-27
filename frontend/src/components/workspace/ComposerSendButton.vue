<script setup>
// The round Send button of both composers (#665, owner): no word, at every width, and a plain
// up-arrow in place of the paper plane (#686, owner). The parent names it (aria-label and title:
// "Send", "Queue", "Sending…"); queue adds a small dot for a message that will wait until the
// agent is ready.
defineProps({ queue: Boolean })
</script>
<template>
  <button class="primary composer-send">
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"
      stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
    <span v-if="queue" class="queue-mark" aria-hidden="true"></span>
  </button>
</template>
<style scoped>
button.composer-send { position: relative; display: inline-grid; place-items: center; flex: none; width: var(--composer-target); height: var(--composer-target); padding: 0; border-radius: 14px; }
.queue-mark { position: absolute; top: -3px; right: -3px; width: 9px; height: 9px; box-sizing: border-box; border: 2px solid var(--panel); border-radius: 50%; background: var(--warn); }
/* A circle is as wide as it is high, under the 36 px every other touch control keeps: its hit area
   reaches 6 px sideways instead of half the gap, and the margin keeps that clear of its left
   neighbour's. */
@media (pointer: coarse) {
  button.composer-send { min-width: 0; margin-left: calc((var(--composer-hit) - var(--composer-target) - var(--composer-gap)) / 2); }
  .message-composer button.primary.composer-send::before { inset: calc((var(--composer-target) - var(--composer-hit)) / 2 - 1px); }
}
</style>
