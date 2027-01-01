<script setup>
import { fileSize } from '../../lib/files.js'
import { visibleText } from '../../lib/visible-text.js'
import { useDownloads } from '../../lib/browser-downloads.js'

defineProps({ row: { type: Object, required: true } })
const downloads = useDownloads()
const outcomes = {
  cancelled: 'Cancelled', approved: 'Approved, waiting for the agent', sending: 'Sending', uploaded: 'Uploaded', declined: 'Declined', expired: 'Expired',
  full: 'Upload space full. Close finished tabs or reload the page.', page_changed: 'Page changed', changed: 'File changed', unconfirmed: 'Check the website before trying again'
}
</script>

<template>
  <p data-upload>
    ↑ {{ outcomes[row.state] }} · <bdi>{{ row.site }}</bdi>
    <span v-for="(file, index) in row.items" :key="index">
      · <bdi>{{ visibleText(file.name) }}</bdi> · {{ fileSize(file.size) }}
      <button v-if="file.fileId" type="button" @click="downloads.open(file.fileId)">Open in Files</button>
    </span>
    <span v-if="row.byPermission"> · {{ ['uploaded', 'sending', 'unconfirmed'].includes(row.state) ? 'Sent without asking' : 'Allowed without asking' }}</span>
  </p>
</template>
