<script setup>
// How a background task ended, beside the word that says it. Hidden from screen readers for that reason.
defineProps({ state: { type: String, default: '' } })
const SHAPES = { finished: 'm2.500 7.500 3 3 6-7', failed: 'm3 3 8 8M11 3l-8 8', stopped: 'M3.500 3.500h7v7h-7z' }
</script>

<template>
  <svg class="mark" :class="state" aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" :data-notice-mark="state || 'other'">
    <path :d="SHAPES[state] || 'M4 7h6'" /></svg>
</template>

<style scoped>
.mark { flex: none; }
.finished { color: var(--ok); }
.failed { color: var(--danger); }
</style>
