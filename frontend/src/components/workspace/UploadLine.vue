<script setup>
import { useFileDeletions } from '../../lib/file-deletions.js'
import { fileSize } from '../../lib/files.js'
import { visibleText } from '../../lib/visible-text.js'
import { useDownloads } from '../../lib/browser-downloads.js'
const history = useFileDeletions()

defineProps({ row: { type: Object, required: true } })
const downloads = useDownloads()
const outcomes = {
  routine: 'Routine upload refused', cancelled: 'Cancelled', approved: 'Approved, waiting for the agent', sending: 'Sending', uploaded: 'Uploaded', declined: 'Declined', expired: 'Expired',
  full: 'Upload space full. Close finished tabs or reload the page.', page_changed: 'Page changed', changed: 'File changed', unconfirmed: 'Check the website before trying again'
}
</script>

<template>
  <p data-upload>
    ↑ {{ outcomes[row.state] }} <template v-if="row.site">· <bdi>{{ row.site }}</bdi></template>
    <span v-for="(file, index) in row.items" :key="index">
      · <bdi>{{ visibleText(file.name) }}</bdi> · {{ fileSize(file.size) }}
      <span v-if="history?.deleted.value.has(file.fileId)">This file was deleted</span>
      <button v-else-if="file.fileId" type="button" @click="downloads.open(file.fileId)">Open in Files</button>
    </span>
    <span v-if="row.byPermission"> · {{ row.state === 'uploaded' ? 'Sent without asking' : 'Allowed without asking' }}</span>
    <span v-if="row.runSummary"><br>{{ row.runSummary }}</span>
  </p>
</template>
