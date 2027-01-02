<script setup>
import FileDeletionLines from '../FileDeletionLines.vue'
import { computed } from 'vue'
import UploadLine from './UploadLine.vue'
import DownloadLine from './DownloadLine.vue'
import { useDownloads } from '../../lib/browser-downloads.js'
const downloads = useDownloads()
const selections = computed(() => downloads?.uploads?.value.filter(row => row.state !== 'pending') ?? [])
const rows = computed(() => downloads?.items.value.filter(row => row.state !== 'armed' && row.state !== 'missed'
  && row.reason !== 'cancelled') ?? [])
const earlierFailed = computed(() => rows.value.slice(1).every(row => ['failed', 'interrupted'].includes(row.state)))
</script>

<template>
  <FileDeletionLines recent-only />
  <section v-if="selections.length" class="downloads" aria-label="Browser uploads">
    <details v-if="selections.length > 1">
      <summary>{{ selections.length - 1 }} earlier {{ selections.length === 2 ? 'upload' : 'uploads' }}</summary>
      <UploadLine v-for="row in selections.slice(1).reverse()" :key="row.id" :row="row" />
    </details>
    <UploadLine :row="selections[0]" role="status" />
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
:deep(button) { min-height: 32px; font-size: inherit; }
@media (pointer: coarse), (max-width: 760px) { :deep(button) { min-height: 44px; } }
summary { display: flex; align-items: center; cursor: pointer; min-height: 32px; }
summary::before { content: '▸'; margin-right: 6px; }
details[open] summary::before { content: '▾'; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
