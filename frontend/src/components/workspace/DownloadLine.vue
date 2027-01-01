<script setup>
import { fileSize } from '../../lib/files.js'
import { useDownloads } from '../../lib/browser-downloads.js'
defineProps({ row: { type: Object, required: true } })
const downloads = useDownloads()
function outcome(row) {
  if (row.state === 'complete') return 'Downloaded'
  if (row.state === 'removed') return 'Download removed'
  if (row.state === 'saving') return 'Saving download…'
  if (row.reason === 'page_generated_file') return 'This page builds its own file. Saving it is not supported yet.'
  if (row.reason === 'download_not_started') return 'No download started in 60 seconds.'
  if (['file_too_large', 'too_large'].includes(row.reason)) return 'Download too large for Files.'
  if (row.reason === 'download_timeout') return 'Download timed out.'
  return 'Download interrupted. Try again.'
}
</script>

<template>
  <span aria-hidden="true">↓ </span>{{ outcome(row) }}
  <bdi v-if="row.name"> {{ row.name }}</bdi><span v-if="row.size"> · {{ fileSize(row.size) }}</span>
  <bdi v-if="row.site"> · {{ row.site }}</bdi>
  <span v-if="row.discarded"> · {{ row.discarded }} discarded</span>
  <button v-if="row.fileId" type="button" @click="downloads.open(row.fileId)">Open in Files</button>
</template>

<style scoped>
button { min-height: 32px; font-size: inherit; margin-left: 6px; }
@media (pointer: coarse), (max-width: 760px) { button { min-height: 44px; } }
</style>
