<script setup>
import SessionIcon from './SessionIcon.vue'
import { computed, ref } from 'vue'
import ConvertSessionCard from './ConvertSessionCard.vue'
import { QUESTION_OPEN, canPause, needsYou, questionTooltip, sessionStatus, statusStyle } from '../lib/status.js'
import { sessionCapabilities } from '../lib/access.js'
import { repoShortName, sessionMatches, sessionRepoUrl } from '../lib/text.js'
import { authLabel } from '../lib/agent.js'
import { formatRemaining, isExpiringSoon } from '../lib/expiry.js'
import { canConvert } from '../lib/conversion.js'
import { resourceSummary } from '../lib/resources.js'
import { nestShared } from '../lib/projects.js'
import { groupLabel } from '../lib/groups.js'
import { formatNextRun } from '../lib/schedule.js'

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  projects: { type: Array, default: () => [] },
  query: { type: String, default: '' },
  // The Routines page: the same rows, only the sessions that run on a schedule.
  routines: { type: Boolean, default: false },
  // The Inbox's "See all" arrives with the list it came from already chosen.
  initialFilter: { type: String, default: 'All' }
})
const emit = defineEmits(['select', 'new', 'remove', 'resume', 'pause', 'edit', 'duplicate', 'converted'])

// The row whose "Continue interactively" card is folded out; one at a time, and no dialog.
const convertingId = ref(null)
function toggleConvert(id) { convertingId.value = convertingId.value === id ? null : id }
function converted(id, surface) { convertingId.value = null; emit('converted', id, surface) }

const SHARED_GROUP = 'Shared with me'
const GROUP_BYS = ['Project', 'Repository', 'Status', 'None']
const FILTERS = ['All', 'Running', QUESTION_OPEN, 'Waiting', 'Scheduled', 'Paused', 'Done', 'Failed']
const groupBy = ref('Project')
const filter = ref(props.initialFilter)

const projectName = computed(() => Object.fromEntries(props.projects.map(p => [p.id, p.name])))

function groupKey(s) {
  switch (groupBy.value) {
    case 'Repository': return repoShortName(sessionRepoUrl(s)) || 'No repository'
    case 'Status': return sessionStatus(s)
    case 'None': return 'All sessions'
    default:
      if (s.accessRole && s.accessRole !== 'Owner') return SHARED_GROUP
      return projectName.value[s.projectId] || 'No project'
  }
}

const own = computed(() => props.routines ? props.sessions.filter(s => s.mode === 'Scheduled') : props.sessions)
const filtered = computed(() => own.value
  .filter(s => sessionMatches(s, props.query))
  .filter(s => props.routines || filter.value === 'All' || sessionStatus(s) === filter.value))

const groups = computed(() => {
  const names = [...new Set(filtered.value.map(groupKey))]
  return names.map(name => {
    const sessions = filtered.value.filter(s => groupKey(s) === name)
    return { name, sessions: name === SHARED_GROUP ? nestShared(sessions) : sessions }
  })
})

const counts = computed(() => ({
  total: own.value.length,
  running: own.value.filter(s => ['Running', 'Pending'].includes(s.phase)).length,
  waiting: own.value.filter(needsYou).length
}))

function repoLine(s) {
  const repo = repoShortName(sessionRepoUrl(s))
  return [repo, s.schedule && `${s.schedule} ${s.timeZone || 'Etc/UTC'}`, s.schedule && `next run ${formatNextRun(s.nextRunAt, s.timeZone)}`].filter(Boolean).join(' · ')
}
</script>
<template>
  <div class="sessions-page">
    <div class="head">
      <div>
        <h2>{{ routines ? 'Routines' : 'All sessions' }}</h2>
        <div class="sub">{{ counts.total }} total · {{ counts.running }} running<template v-if="counts.waiting"> · {{ counts.waiting }} waiting on you</template></div>
      </div>
      <div class="group-by">
        <span class="gb-label">Group by</span>
        <button v-for="g in GROUP_BYS" :key="g" class="chip" :class="{ on: groupBy === g }" @click="groupBy = g">{{ g }}</button>
      </div>
    </div>
    <div v-if="!routines" class="filters">
      <button v-for="f in FILTERS" :key="f" class="chip filter" :class="{ on: filter === f }" @click="filter = f">{{ f }}</button>
    </div>
    <div v-for="grp in groups" :key="grp.name" class="group">
      <div class="group-name">{{ grp.name.toUpperCase() }}</div>
      <div class="card rows">
        <template v-for="s in grp.sessions" :key="s.id">
          <div class="row" :class="{ nested: s.nestDepth > 0 }" :style="s.nestDepth ? { '--nest': s.nestDepth } : null" @click="$emit('select', s.id)">
            <div class="row-status">
              <span class="st" :style="{ color: statusStyle(s).color }" :title="questionTooltip(s) || null">{{ sessionStatus(s) }}</span>
              <span v-if="s.failureReason" class="startup-failure" data-session-failure-marker>Cannot start</span>
              <span class="mode">{{ s.mode }}<template v-if="s.agent"> · {{ s.agent }}<template v-if="s.authMode"> / {{ authLabel(s.authMode) }}</template></template></span>
            </div>
            <div class="row-main">
              <div class="row-title">{{ s.title }}</div>
              <div v-if="s.description" class="row-desc" data-session-description>{{ s.description }}</div>
              <div class="row-repo">{{ repoLine(s) }}<span v-if="s.sharedBy" class="shared-by" data-shared-role> · {{ s.accessRole }} · by {{ s.sharedBy }}</span><span v-if="s.sharedViaProject" class="shared-by" data-shared-via-project> · via project {{ s.sharedViaProject }}</span><span v-else-if="s.sharedViaGroup" class="shared-by" data-shared-via-group> · via group {{ groupLabel(s.sharedViaGroup) }}</span><span v-if="s.parentTitle" class="shared-by" data-child-marker> · child of {{ s.parentTitle }}</span><span v-if="s.expiresAt" class="expires" :class="{ soon: isExpiringSoon(s.expiresAt) }" data-expires-at>{{ repoLine(s) || s.sharedBy ? ' · ' : '' }}<SessionIcon name="expiry" /> expires in {{ formatRemaining(s.expiresAt) }}</span></div>
              <div v-if="s.secretsPendingRestart" class="row-resources" data-secrets-pending><span class="pending">secret variables change at the next restart</span></div>
              <div v-if="s.resources" class="row-resources" data-session-resources title="Request / limit">{{ resourceSummary(s.resources) }}<span v-if="s.resourcesPendingRestart" class="pending" data-resources-pending> · applies at the next restart</span></div>
            </div>
            <div v-if="sessionCapabilities(s).canManage" class="row-actions">
              <button class="act" title="Duplicate session" @click.stop="$emit('duplicate', s.id)" aria-label="Duplicate session"><SessionIcon name="duplicate" /></button>
              <button v-if="canPause(s)" class="act" title="Pause session" @click.stop="$emit('pause', s.id)">❚❚</button>
              <span v-if="s.outdatedImage" class="status">outdated image</span>
      <button v-if="s.canResume" class="act" title="Resume session" @click.stop="$emit('resume', s.id)">▶</button>
              <button v-if="canConvert(s)" class="act" :class="{ on: convertingId === s.id }" title="Continue interactively" data-convert-action @click.stop="toggleConvert(s.id)">↪</button>
              <button class="act" title="Edit session" @click.stop="$emit('edit', s.id)">✎</button>
              <button class="act del" title="Delete session" @click.stop="$emit('remove', s.id)">✕</button>
            </div>
          </div>
          <ConvertSessionCard v-if="convertingId === s.id && canConvert(s)" :session="s" dismissible
            @converted="converted" @cancel="convertingId = null" />
        </template>
      </div>
    </div>
    <div v-if="!groups.length" class="empty">
      <p>{{ routines && !own.length ? 'No routines yet. A routine is a task an agent repeats on a schedule.' : 'No sessions match.' }}</p>
      <button class="primary" @click="$emit('new')">{{ routines ? 'New routine' : 'New task' }}</button>
    </div>
  </div>
</template>
<style scoped>
.startup-failure { color: var(--danger); font-size: 11px; font-weight: 600; white-space: nowrap; }
.sessions-page { flex: 1; min-width: 0; padding: 26px 28px; display: flex; flex-direction: column; gap: 18px; overflow-y: auto; }
.head { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
h2 { font-size: 28px; font-weight: 700; margin: 0; }
.sub { font-size: 14px; color: var(--muted-2); margin-top: 4px; }
.group-by { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gb-label { font-size: 12px; color: var(--muted-3); margin-right: 2px; }
.chip { font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 999px; border: 1px solid transparent; background: none; color: var(--muted-3); }
.chip:hover { color: var(--text); background: var(--hover); }
.chip.on { background: var(--panel-2); color: var(--text); border-color: var(--border-3); }
.filters { display: flex; gap: 8px; flex-wrap: wrap; }
.chip.filter { background: var(--panel); border-color: var(--border-2); color: var(--muted); }
.chip.filter.on { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent-2); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
.group { display: flex; flex-direction: column; gap: 8px; }
.group-name { font-size: 12px; font-weight: 700; letter-spacing: 0.08em; color: var(--muted-3); padding: 4px 2px 0; }
.rows { overflow: hidden; }
.row { padding: 12px 18px; display: flex; align-items: center; gap: 12px; cursor: pointer; }
.row + .row { border-top: 1px solid var(--border); }
.row:hover { background: var(--hover); }
.row.nested { padding-left: calc(18px + min(var(--nest), 4) * 16px); }
.row-status { width: 150px; flex-shrink: 0; display: flex; flex-direction: column; gap: 2px; }
.st { font-size: 11px; font-weight: 700; }
.mode { font-size: 11px; color: var(--muted-3); font-weight: 600; }
.row-main { flex: 1; min-width: 0; }
.row-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-desc { font-size: 12px; color: var(--muted-2); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-repo { font-family: var(--mono); font-size: 12px; color: var(--muted-3); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shared-by { color: var(--accent); }
.row-resources { font-family: var(--mono); font-size: 11px; color: var(--muted-3); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-resources .pending { color: var(--warn); }
.expires { color: var(--muted); }
.expires.soon { color: var(--warn); font-weight: 700; }
.row-actions { display: flex; gap: 4px; flex-shrink: 0; }
.act { width: 28px; height: 28px; display: flex; align-items: center; justify-content: center; font-size: 13px; border-radius: 8px; border: none; background: none; color: var(--muted); padding: 0; }
.act:hover { background: var(--panel-2); color: var(--text); }
.act.on { background: var(--panel-2); color: var(--accent-2); }
.act.del:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); color: var(--danger); }
.empty { margin: 40px auto; text-align: center; color: var(--muted); }
@media (max-width: 620px) {
  .sessions-page { padding: 20px 16px; }
  .row { align-items: flex-start; padding: 12px; }
  .row-status { width: 112px; }
}
</style>
