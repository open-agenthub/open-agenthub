<script setup>
// One thing the CLI did on its own (#1000): a line of the record, not a turn. The text behind it comes
// from commands, other agents and the model, so it is only ever shown as plain text.
import { computed } from 'vue'
import { fullMessageTime, isoMessageTime, shortMessageTime } from '../../lib/message-time.js'
const props = defineProps({ item: { type: Object, required: true }, current: { type: Number, default: null } })
const kind = computed(() => props.item.notice?.kind || '')
const state = computed(() => props.item.notice?.state || '')
// The line of an output repeats its first line; beside its command the whole text says it better.
const body = computed(() => props.item.notice?.body || '')
const output = computed(() => props.item.output?.notice?.body || '')
const folded = computed(() => !!(body.value || output.value))
const isCurrent = index => index === props.current
</script>

<template>
  <details v-if="folded" class="notice" :class="{ compaction: kind === 'compaction', 'find-current': isCurrent(item.index) }" :data-find-index="item.index" data-conversation-note
    :data-notice="kind" :data-notice-state="state || null">
    <summary>
      <span class="line">
        <svg v-if="kind === 'task'" class="mark" :class="state" aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path :d="state === 'finished' ? 'm2.500 7.500 3 3 6-7' : state === 'failed' ? 'm3 3 8 8M11 3l-8 8' : state === 'stopped' ? 'M3.500 3.500h7v7h-7z' : 'M4 7h6'" /></svg>
        <span class="text">{{ item.text }}</span><time v-if="item.at" class="time" :datetime="isoMessageTime(item.at)" :title="fullMessageTime(item.at)">{{ shortMessageTime(item.at) }}</time>
      </span>
    </summary>
    <pre v-if="body" tabindex="0" :aria-label="item.text">{{ body }}</pre>
    <pre v-if="output" tabindex="0" :aria-label="`Output of ${item.text}`" :data-find-index="item.output.index" :class="{ 'find-current': isCurrent(item.output.index) }">{{ output }}</pre>
  </details>
  <p v-else class="notice plain" :class="{ 'find-current': isCurrent(item.index) }" :data-find-index="item.index" data-conversation-note :data-notice="kind || null">{{ item.text }}<time
    v-if="item.at" class="time" :datetime="isoMessageTime(item.at)" :title="fullMessageTime(item.at)">{{ shortMessageTime(item.at) }}</time></p>
</template>

<style scoped>
.notice { min-width: 0; margin: 0; color: var(--muted-3); font-size: 12px; }
.plain { text-align: center; overflow-wrap: anywhere; }
summary { display: flex; justify-content: center; align-items: center; min-height: 24px; box-sizing: border-box; border-radius: 6px; list-style: none; cursor: pointer; }
summary::-webkit-details-marker { display: none; }
summary:hover { color: var(--strong); }
summary:focus-visible, pre:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.line { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 2px 6px; }
/* The one sign that there is more: it turns when the text is open. */
.line::after { content: '›'; flex: none; font-size: 16px; line-height: 1; }
details[open] > summary .line::after { transform: rotate(90deg); }
.text { min-width: 0; overflow-wrap: anywhere; }
.mark { flex: none; }
.mark.finished { color: var(--ok); }
.mark.failed { color: var(--danger); }
.time { flex: none; margin-left: 8px; cursor: default; }
.line .time { margin-left: 2px; }
/* The start of a new context reads like the other boundaries of the conversation. */
.compaction { padding: 10px 0; }
.compaction summary::before, .compaction summary::after { content: ''; flex: 1; border-top: 1px solid var(--border-2); }
pre { max-height: 384px; margin: 6px 0 0; padding: 12px 14px; overflow: auto; border: 1px solid var(--border); border-radius: 12px; background: var(--panel-2); color: var(--muted); font: 12px/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.find-current { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 12px; }
@media (pointer: coarse) { summary { min-height: 44px; } }
</style>
