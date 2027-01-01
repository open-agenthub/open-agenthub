<script setup>
import { useDownloads } from '../lib/browser-downloads.js'
const downloads = useDownloads()
</script>

<template>
  <button v-if="downloads" type="button" class="save-download" data-save-download
    :aria-pressed="!!downloads.active.value" :aria-disabled="downloads.pending.value"
    title="Save one download to Files in the next 60 seconds. Press again to cancel."
    @click="downloads.toggle">{{ downloads.active.value ? 'Cancel save' : 'Save next download' }}</button>
</template>

<style scoped>
.save-download[aria-pressed=true] { outline: 2px solid currentColor; outline-offset: -4px; }
.save-download:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
</style>
