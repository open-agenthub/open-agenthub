<script setup>
import { useFileDeletions } from '../../lib/file-deletions.js'
import { computed } from 'vue'
import { fileSize } from '../../lib/files.js'
import { useDownloads } from '../../lib/browser-downloads.js'
import NavIcon from '../NavIcon.vue'
const history = useFileDeletions()
const props = defineProps({ row: { type: Object, required: true } })
const downloads = useDownloads()
const failed = computed(() => ['failed', 'interrupted'].includes(props.row.state))
function outcome(row) {
  if (row.state === 'complete') return 'Downloaded'
  if (row.state === 'removed') return 'Download removed'
  if (row.state === 'saving' || row.state === 'receiving') return 'Saving download…'
  if (row.reason === 'page_generated_file') return 'The file created by this page was not saved. Try the original page’s download link if available.'
  if (row.reason === 'download_not_started') return 'No download started. Open the page with the file, then press Save next download again.'
  if (['file_too_large', 'too_large'].includes(row.reason)) {
    const bytes = row.limitBytes
    const limit = bytes % 1024 === 0 && (bytes < 1048576 || bytes % 1048576 === 0)
      ? fileSize(bytes).replace('.0 MiB', ' MiB') : bytes + ' B'
    return 'The file exceeds the ' + (bytes ? limit + ' ' : '') + 'limit for Files. Choose a smaller file.'
  }
  if (row.reason === 'download_timeout') return 'The download timed out. Try again.'
  return 'The download was interrupted. Try again.'
}
</script>

<template>
  <NavIcon :name="failed ? 'warning' : 'download'" :class="{ failed }" />
  <template v-if="failed && row.name"><bdi>{{ row.name }}</bdi> was not saved. </template>
  {{ outcome(row) }}
  <bdi v-if="!failed && row.name"> {{ row.name }}</bdi><span v-if="row.size"> · {{ fileSize(row.size) }}</span>
  <bdi v-if="row.site"> · {{ row.site }}</bdi>
  <span v-if="row.discarded"> · {{ row.discarded }} discarded</span>
  <span v-if="history?.deleted.value.has(row.fileId)">This file was deleted</span>
  <button v-else-if="row.fileId" type="button" @click="downloads.open(row.fileId)">Open in Files</button>
</template>

<style scoped>
svg { vertical-align: middle; margin-right: 6px; }
.failed { color: var(--warn); }
button { min-height: 32px; font-size: inherit; margin-left: 6px; }
@media (pointer: coarse), (max-width: 760px) { button { min-height: 44px; } }
</style>
