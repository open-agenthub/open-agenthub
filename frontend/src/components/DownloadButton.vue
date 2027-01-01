<script setup>
import { computed } from 'vue'
import { useDownloads } from '../lib/browser-downloads.js'
import NavIcon from './NavIcon.vue'
const downloads = useDownloads()
const armed = computed(() => !!downloads?.active.value)
const label = computed(() => armed.value ? 'Saving next download · Cancel' : 'Save next download')
</script>

<template>
  <button v-if="downloads" type="button" class="save-download" data-save-download
    :aria-pressed="armed" :aria-disabled="downloads.pending.value"
    :aria-label="label" :title="label" @click="downloads.toggle">
    <template v-if="armed">Saving next download <span class="cancel">Cancel</span></template>
    <template v-else><NavIcon name="download" /><span class="label">{{ label }}</span></template>
  </button>
</template>

<style scoped>
button.save-download { display: inline-flex; gap: 6px; align-items: center; justify-content: center; color: inherit; background: transparent; border: 1px solid currentColor; }
.cancel { text-decoration: underline; }
button.save-download:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@container (max-width: 640px) {
  .label { display: none; }
  button.save-download { min-width: 44px; min-height: 44px; }
  button.save-download[aria-pressed=true] { flex-direction: column; gap: 0; line-height: 1.2; }
}
</style>
