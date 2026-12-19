<script setup>
// The round Send button of both composers (#665, owner): a paper plane and no word, at every
// width. The parent names it (aria-label and title: "Send", "Queue", "Sending…"); queue adds a
// small dot for a message that will wait until the agent is ready.
defineProps({ queue: Boolean })
</script>
<template>
  <button class="primary composer-send">
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
      stroke-linecap="round" stroke-linejoin="round"><path d="M21 3 3 10.5l7 2.5 2.5 7L21 3ZM10 13l5-5" /></svg>
    <span v-if="queue" class="queue-mark" aria-hidden="true"></span>
  </button>
</template>
<style scoped>
button.composer-send { position: relative; display: inline-grid; place-items: center; flex: none; width: var(--composer-target); height: var(--composer-target); padding: 0; border-radius: 50%; }
.queue-mark { position: absolute; top: -3px; right: -3px; width: 9px; height: 9px; box-sizing: border-box; border: 2px solid var(--panel); border-radius: 50%; background: var(--warn); }
/* A circle is as wide as it is high, under the 36 px every other touch control keeps: its hit area
   reaches 6 px sideways instead of half the gap, and the margin keeps that clear of its left
   neighbour's. */
@media (pointer: coarse) {
  button.composer-send { min-width: 0; margin-left: calc((var(--composer-hit) - var(--composer-target) - var(--composer-gap)) / 2); }
  .message-composer button.primary.composer-send::before { inset: calc((var(--composer-target) - var(--composer-hit)) / 2 - 1px); }
}
</style>
