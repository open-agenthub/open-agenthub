<script setup>
import { computed } from 'vue'
import { fileSize } from '../../lib/files.js'
import { visibleText } from '../../lib/visible-text.js'
import DownloadLine from './DownloadLine.vue'
import { useDownloads } from '../../lib/browser-downloads.js'
const downloads = useDownloads()
const selections = computed(() => downloads?.uploads?.value.filter(row => row.state !== 'pending') ?? [])
const outcomes = {
  cancelled: 'Cancelled', approved: 'Approved, waiting for the agent', sending: 'Sending', uploaded: 'Uploaded', declined: 'Declined', expired: 'Expired',
  full: 'Upload space full. Close finished tabs or reload the page.', page_changed: 'Page changed', changed: 'File changed', unconfirmed: 'Check the website before trying again'
}
const rows = computed(() => downloads?.items.value.filter(row => row.state !== 'armed' && row.state !== 'missed'
  && row.reason !== 'cancelled') ?? [])
const earlierFailed = computed(() => rows.value.slice(1).every(row => ['failed', 'interrupted'].includes(row.state)))
</script>

<template>
  <section v-if="selections.length" class="downloads" aria-label="Browser uploads">
    <component :is="selections.length > 1 ? 'details' : 'div'">
      <summary v-if="selections.length > 1">{{ selections.length }} browser uploads · {{ outcomes[selections[0].state] }}</summary>
      <p v-for="row in selections" :key="row.id" data-upload>
        ↑ {{ outcomes[row.state] }} · <bdi>{{ row.site }}</bdi>
        <span v-for="(file, index) in row.items" :key="index">
          · <bdi>{{ visibleText(file.name) }}</bdi> · {{ fileSize(file.size) }}
          <button v-if="file.fileId" type="button" @click="downloads.open(file.fileId)">Open in Files</button>
        </span>
      </p>
    </component>
  </section>
  <section v-if="rows.length" class="downloads" aria-label="Browser downloads">
    <details v-if="rows.length > 1">
      <summary>{{ rows.length - 1 }} earlier {{ rows.length === 2 ? 'download' : 'downloads' }}{{ earlierFailed ? ', not saved' : '' }}</summary>
      <p v-for="row in rows.slice(1).reverse()" :key="row.transferId" data-download>
        <DownloadLine :row="row" />
      </p>
    </details>
    <p role="status" data-download><DownloadLine :row="rows[0]" /></p>
  </section>
</template>

<style scoped>
.downloads { color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
p { margin: 0; }
button { min-height: 32px; font-size: inherit; }
@media (pointer: coarse), (max-width: 760px) { button { min-height: 44px; } }
summary { display: flex; align-items: center; cursor: pointer; min-height: 32px; }
summary::before { content: '▸'; margin-right: 6px; }
details[open] summary::before { content: '▾'; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
