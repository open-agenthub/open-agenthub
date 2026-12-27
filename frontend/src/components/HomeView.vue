<script setup>
import { computed, onMounted, ref } from 'vue'
import NeedsYouInbox from './NeedsYouInbox.vue'
import { inboxItems } from '../lib/needs-you.js'
import { api } from '../api.js'
import { needsYou, sessionStatus, statusStyle } from '../lib/status.js'
import { formatCost, formatTokens, sessionBilling, totalTokens } from '../lib/usage.js'
import { repoShortName, sessionRepoUrl } from '../lib/text.js'
import { groupLabel } from '../lib/groups.js'

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  needsYou: { type: Object, default: () => ({ decisions: [], approvals: [] }) }
})
const emit = defineEmits(['select', 'sessions', 'usage', 'new', 'resume', 'changed'])

const summary = ref(null)
const usageRows = ref([])

onMounted(async () => {
  try {
    [summary.value, usageRows.value] = await Promise.all([api.usageSummary(), api.usageSessions()])
  } catch { /* usage telemetry may be disabled — the dashboard still works */ }
})

const waiting = computed(() => inboxItems({ sessions: props.sessions, ...props.needsYou }))
const waitingSessions = computed(() => new Set(props.sessions.filter(needsYou).map(s => s.id)))
const running = computed(() => props.sessions.filter(s => ['Running', 'Pending'].includes(s.phase)))
const shared = computed(() => props.sessions.filter(isShared))
const listed = computed(() => props.sessions.filter(s => !isShared(s) && !waitingSessions.value.has(s.id)).slice(0, 6))
function isShared(s) { return s.accessRole && s.accessRole !== 'Owner' }
const paused = computed(() => props.sessions.filter(s => s.phase === 'Paused'))
const headline = computed(() => {
  const n = waiting.value.length
  if (n === 1) return 'One thing needs you.'
  if (n > 1) return `${n} things need you.`
  if (running.value.length) return 'All quiet — your agents are working.'
  return 'Give an agent a task.'
})
const subline = computed(() => {
  const parts = []
  parts.push(`${running.value.length} running`)
  if (paused.value.length) parts.push(`${paused.value.length} paused`)
  if (summary.value) {
    parts.push(`${formatCost(summary.value.apiCostUsd ?? summary.value.costUsd)} API spend so far`)
    if (summary.value.subscriptionTokens > 0)
      parts.push(`${formatTokens(summary.value.subscriptionTokens)} subscription tokens`)
  }
  return parts.join(' · ')
})
const topSpend = computed(() => {
  // API spend only: a CLI's price-table figure for a subscription session is nobody's bill.
  const rows = usageRows.value.map(r => ({ ...r, spend: sessionBilling(r).usd }))
    .filter(r => r.spend > 0).sort((a, b) => b.spend - a.spend).slice(0, 3)
  const max = rows[0]?.spend || 0
  return rows.map(r => ({ ...r, pct: max ? Math.round((r.spend / max) * 100) : 0 }))
})
function repoLabel(s) { return repoShortName(sessionRepoUrl(s)) }
</script>
<template>
  <div class="home">
    <div>
      <h2 class="headline">{{ headline }}</h2>
      <div class="subline">{{ subline }}</div>
    </div>
    <div class="grid">
      <NeedsYouInbox :sessions="sessions" :needs-you="props.needsYou" @select="$emit('select', $event)" @changed="$emit('changed')" @new="$emit('new')" />
      <div class="stats-col">
        <div class="stat-row">
          <div class="stat card"><div class="stat-label">Running now</div><div class="stat-value">{{ running.length }}</div></div>
          <div class="stat card click" @click="$emit('usage')"><div class="stat-label">API cost</div><div class="stat-value">{{ summary ? formatCost(summary.apiCostUsd ?? summary.costUsd) : '—' }}</div><div v-if="summary && summary.subscriptionTokens > 0" class="stat-note">+ {{ formatTokens(summary.subscriptionTokens) }} subscription tokens</div></div>
        </div>
        <div class="card spend click" @click="$emit('usage')">
          <div class="spend-head"><span>Top spend by session</span><span class="more">Usage →</span></div>
          <template v-if="topSpend.length">
            <div v-for="r in topSpend" :key="r.sessionId" class="spend-row">
              <div class="spend-line"><span class="spend-title">{{ r.title || 'Untitled session' }}</span><span class="spend-cost">{{ formatCost(r.spend) }}</span></div>
              <div class="spend-bar"><div class="spend-fill" :style="{ width: r.pct + '%' }"></div></div>
            </div>
          </template>
          <p v-else class="idle-text">No API spend recorded — subscription usage is on the Usage page.</p>
        </div>
      </div>
    </div>
    <div v-if="shared.length" class="card list" data-home-shared>
      <div class="list-head">Shared with me</div>
      <button v-for="s in shared" :key="s.id" class="row shared-row" :data-home-session="s.id" @click="$emit('select', s.id)">
        <span class="pill" :style="{ color: statusStyle(s).color, background: statusStyle(s).bg }">{{ sessionStatus(s) }}</span>
        <span class="row-title">{{ s.title }}</span>
        <span class="shared-meta">{{ s.accessRole }} · shared by {{ s.sharedBy }}<template v-if="s.sharedViaProject"> · via project {{ s.sharedViaProject }}</template><template v-else-if="s.sharedViaGroup"> · via group {{ groupLabel(s.sharedViaGroup) }}</template></span>
      </button>
    </div>
    <div class="card list">
      <div class="list-head"><span>What your agents are up to</span><button class="ghost more" @click="$emit('sessions')">All sessions →</button></div>
      <div v-for="s in listed" :key="s.id" class="row" @click="$emit('select', s.id)">
        <span class="pill" :style="{ color: statusStyle(s).color, background: statusStyle(s).bg }">{{ sessionStatus(s) }}</span>
        <span class="row-title">{{ s.title }} <code v-if="repoLabel(s)" class="row-repo">— {{ repoLabel(s) }}</code></span>
        <span v-if="s.schedule" class="row-meta">{{ s.schedule }} {{ s.timeZone || 'Etc/UTC' }}</span>
        <span v-if="s.outdatedImage" class="status">outdated image</span>
      <button v-if="s.canResume" class="ghost resume" @click.stop="$emit('resume', s.id)">Resume</button>
      </div>
      <div v-if="!listed.length" class="row none">No sessions yet — start one with “Give an agent a task”.</div>
    </div>
  </div>
</template>
<style scoped>
.home { flex: 1; min-width: 0; padding: 26px 28px; display: flex; flex-direction: column; gap: 20px; overflow-y: auto; }
.headline { font-size: 30px; font-weight: 700; margin: 0; }
.subline { font-size: 14px; color: var(--muted-2); margin-top: 5px; }
.grid { display: flex; gap: 14px; flex-wrap: wrap; }
.idle-text { color: var(--muted); font-size: 13px; margin: 0; }
.stats-col { flex: 1; min-width: 300px; display: flex; flex-direction: column; gap: 14px; }
.stat-row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.stat { padding: 15px 17px; }
.stat-label { font-size: 12px; color: var(--muted-2); }
.stat-value { font-family: var(--display); font-size: 30px; font-weight: 700; margin-top: 5px; color: var(--strong); }
.stat-note { font-size: 11px; color: var(--muted-3); margin-top: 3px; }
.click { cursor: pointer; }
.click:hover { border-color: var(--border-3); }
.spend { padding: 15px 17px; flex: 1; }
.spend-head { display: flex; justify-content: space-between; font-weight: 600; font-size: 13px; margin-bottom: 10px; }
button.more { min-height: 24px; }
@media (max-width: 560px) { .home { padding: 16px 14px; gap: 14px; } }
@media (max-width: 700px) { .home :deep(button) { min-height: 44px; min-width: 44px; } }
.more { color: var(--muted-3); font-weight: 500; font-size: 12px; }
.more:hover { color: var(--accent); background: none; }
.spend-row { margin-bottom: 8px; }
.spend-line { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px; }
.spend-title { color: var(--btn-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.spend-cost { font-family: var(--mono); color: var(--muted); flex-shrink: 0; margin-left: 10px; }
.spend-bar { height: 4px; background: var(--border); border-radius: 2px; }
.spend-fill { height: 4px; background: var(--accent); border-radius: 2px; }
.list { overflow: hidden; }
.list-head { padding: 13px 18px; font-weight: 700; font-size: 14px; display: flex; justify-content: space-between; align-items: center; color: var(--strong); }
.row { padding: 11px 18px; display: flex; align-items: center; gap: 12px; border-top: 1px solid var(--border); cursor: pointer; }
.shared-row { width: 100%; text-align: left; background: transparent; border-radius: 0; color: inherit; font: inherit; }
.row.shared-row .pill { width: auto; min-width: 78px; white-space: nowrap; }
.shared-meta { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.row:hover { background: var(--hover); }
.row .pill { width: 78px; text-align: center; flex-shrink: 0; }
.row-title { flex: 1; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-repo { font-family: var(--mono); font-size: 12px; color: var(--muted-3); }
.row-meta { font-family: var(--mono); font-size: 12px; color: var(--muted-3); flex-shrink: 0; }
.resume { color: var(--accent); font-weight: 700; font-size: 13px; }
.none { color: var(--muted); cursor: default; }
.none:hover { background: none; }
</style>
