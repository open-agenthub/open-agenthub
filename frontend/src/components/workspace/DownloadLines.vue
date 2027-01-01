<script setup>
import { computed } from 'vue'
import DownloadLine from './DownloadLine.vue'
import { useDownloads } from '../../lib/browser-downloads.js'
const downloads = useDownloads()
const rows = computed(() => downloads?.items.value.filter(row => row.state !== 'armed' && row.state !== 'missed'
  && row.reason !== 'cancelled') ?? [])
const earlierFailed = computed(() => rows.value.slice(1).every(row => ['failed', 'interrupted'].includes(row.state)))
</script>

<template>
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
summary { display: flex; align-items: center; cursor: pointer; min-height: 32px; }
summary::before { content: '▸'; margin-right: 6px; }
details[open] summary::before { content: '▾'; }
@media (pointer: coarse), (max-width: 760px) { summary { min-height: 44px; } }
</style>
