<script setup>
import MissingSchedule from './MissingSchedule.vue'
import SessionMark from './SessionMark.vue'
import SessionMenu from './workspace/SessionMenu.vue'
import NavIcon from './NavIcon.vue'
import { computed, inject, ref } from 'vue'
import ConvertSessionCard from './ConvertSessionCard.vue'
import { QUESTION_OPEN, YOUR_TURN, canPause, needsYou, questionTooltip, sessionStatus, statusLabel, statusStyle, modeLabel } from '../lib/status.js'
import { sessionCapabilities } from '../lib/access.js'
import { repoShortName, sessionMatches, sessionRepoUrl } from '../lib/text.js'
import { authLabel } from '../lib/agent.js'
import { deletesSoon, deletesWhen } from '../lib/expiry.js'
import { useClock } from '../lib/clock.js'
import { canConvert } from '../lib/conversion.js'
import { resourceSummary } from '../lib/resources.js'
import { nestShared } from '../lib/projects.js'
import { groupLabel } from '../lib/groups.js'
import { formatNextRun } from '../lib/schedule.js'
import { scheduleWords } from '../lib/new-task.js'

const now = useClock()
const props = defineProps({
  sessions: { type: Array, default: () => [] },
  projects: { type: Array, default: () => [] },
  query: { type: String, default: '' },
  // The Routines page: the same rows, only the sessions that run on a schedule.
  routines: { type: Boolean, default: false },
  // The Inbox's "See all" arrives with the list it came from already chosen.
  initialFilter: { type: String, default: 'All' }
})
const emit = defineEmits(['select', 'new', 'remove', 'resume', 'pause', 'edit', 'duplicate', 'converted', 'clear-query'])

// The row whose "Continue interactively" card is folded out; one at a time, and no dialog.
const convertingId = ref(null)
function toggleConvert(id) { convertingId.value = convertingId.value === id ? null : id }
function converted(id, surface) { convertingId.value = null; emit('converted', id, surface) }

const SHARED_GROUP = 'Shared with me'
const GROUP_BYS = ['Project', 'Repository', 'Status', 'None']
const FILTERS = ['All', 'Running', YOUR_TURN, QUESTION_OPEN, 'Scheduled', 'Paused', 'Done', 'Failed']
const groupBy = ref('Project')
const filter = ref(props.initialFilter)

const projectName = computed(() => Object.fromEntries(props.projects.map(p => [p.id, p.name])))

function groupKey(s) {
  switch (groupBy.value) {
    case 'Repository': return repoShortName(sessionRepoUrl(s)) || 'No repository'
    case 'Status': return statusLabel(s)
    case 'None': return 'All sessions'
    default:
      if (s.accessRole && s.accessRole !== 'Owner') return SHARED_GROUP
      return projectName.value[s.projectId] || 'No project'
  }
}

// Sessions a request in the Inbox waits for. The session itself does not say so: without this the page
// called them "Running" and its filters missed them, while the sidebar said "Waiting for your answer".
const asking = inject('sessionsAsking', ref(new Set()))
const known = computed(() => props.sessions.map(s => asking.value.has(s.id) && !s.questionOpen ? { ...s, questionOpen: true } : s))
const own = computed(() => props.routines ? known.value.filter(s => s.mode === 'Scheduled') : known.value)
const filtered = computed(() => own.value
  .filter(s => sessionMatches(s, props.query))
  .filter(s => props.routines || filter.value === 'All' || sessionStatus(s) === filter.value
    // An open question is the person's turn as well, and the count above includes it.
    || filter.value === YOUR_TURN && (s.questionOpen || needsYou(s))))

const groups = computed(() => {
  const names = [...new Set(filtered.value.map(groupKey))]
  return names.map(name => {
    const sessions = filtered.value.filter(s => groupKey(s) === name)
    return { name, sessions: name === SHARED_GROUP ? nestShared(sessions) : sessions }
  })
})

const counts = computed(() => ({
  total: own.value.length,
  running: own.value.filter(s => !s.waitingForFiles && ['Running', 'Pending'].includes(s.phase)).length,
  waiting: own.value.filter(needsYou).length
}))

function repoLine(s) {
  const repo = repoShortName(sessionRepoUrl(s))
  return [s.schedule && s.scheduleState !== 'missing' && `Next run ${formatNextRun(s.nextRunAt, s.timeZone)}`, scheduleWords(s.schedule), repo].filter(Boolean).join(' · ')
}
</script>
<template>
  <div class="sessions-page" data-menu-bounds>
    <div class="head">
      <div>
        <h2>{{ routines ? 'Routines' : 'All sessions' }}</h2>
        <div class="sub">{{ counts.total }} total · {{ counts.running }} running<template v-if="counts.waiting"> · {{ counts.waiting }} your turn</template></div>
      </div>
      <button v-if="routines" type="button" class="primary new" data-new-routine @click="$emit('new')"><NavIcon name="plus" />New routine</button>
    </div>
    <div class="controls">
      <div v-if="!routines" class="filters wide-only" role="group" aria-label="Show">
        <button v-for="f in FILTERS" :key="f" class="chip filter" :class="{ on: filter === f }" :aria-pressed="filter === f ? 'true' : 'false'" @click="filter = f">{{ f }}</button>
      </div>
      <div class="group-by wide-only" role="group" aria-label="Group by">
        <span class="gb-label">Group by</span>
        <button v-for="g in GROUP_BYS" :key="g" class="chip" :class="{ on: groupBy === g }" :aria-pressed="groupBy === g ? 'true' : 'false'" @click="groupBy = g">{{ g }}</button>
      </div>
      <!-- Twelve chips of 44 px took four rows of a phone before the first session. -->
      <label v-if="!routines" class="phone-only">Show<select v-model="filter" data-filter-select><option v-for="f in FILTERS" :key="f">{{ f }}</option></select></label>
      <label class="phone-only">Group by<select v-model="groupBy" data-group-select><option v-for="g in GROUP_BYS" :key="g">{{ g }}</option></select></label>
    </div>
    <!-- The query belongs to the sidebar's field, which may be closed or in a drawer: without this the
         list was short for no visible reason. -->
    <button v-if="query.trim()" type="button" class="query" data-query-clear :aria-label="`Clear the search for ${query.trim()}`" @click="$emit('clear-query')">Search: “{{ query.trim() }}” <span aria-hidden="true">×</span></button>
    <div v-for="grp in groups" :key="grp.name" class="group">
      <div class="group-name">{{ grp.name }}</div>
      <div class="card rows">
        <template v-for="s in grp.sessions" :key="s.id">
          <div class="row" :class="{ nested: s.nestDepth > 0 }" :style="s.nestDepth ? { '--nest': s.nestDepth } : null" :data-session-item="s.id" @click="$emit('select', s.id)">
            <SessionMark :session="s" />
            <div class="row-main">
              <!-- The row takes the pointer; this button is what a keyboard and a screen reader open it with. -->
              <button type="button" class="row-title" data-session-open>{{ s.title }}</button>
              <div class="row-status">
                <span class="st" :style="{ color: statusStyle(s).color }" :title="questionTooltip(s) || null">{{ statusLabel(s) }}</span>
                <span v-if="s.failureReason" class="startup-failure" data-session-failure-marker>{{ s.phase === 'Failed' ? 'open for details' : 'Cannot start' }}</span>
                <span v-if="s.accessRole && s.accessRole !== 'Owner'" class="shared-by" data-shared-role>{{ s.accessRole }}<template v-if="s.sharedBy"> · by {{ s.sharedBy }}</template></span>
                <span v-if="s.sharedViaProject" class="shared-by" data-shared-via-project>via project {{ s.sharedViaProject }}</span>
                <span v-else-if="s.sharedViaGroup" class="shared-by" data-shared-via-group>via group {{ groupLabel(s.sharedViaGroup) }}</span>
                <span v-if="s.parentTitle" class="shared-by" data-child-marker>child of {{ s.parentTitle }}</span>
                <span class="mode">{{ modeLabel(s.mode) }}<template v-if="s.agent"> · {{ s.agent }}<template v-if="s.authMode"> / {{ authLabel(s.authMode) }}</template></template></span>
                <span v-if="s.expiresAt" class="expires" :class="{ soon: deletesSoon(s, now) }" data-expires-at>{{ deletesWhen(s, now) }}</span>
              </div>
              <div v-if="s.description" class="row-desc" data-session-description>{{ s.description }}</div>
              <div v-if="repoLine(s)" class="row-repo">{{ repoLine(s) }}</div>
              <MissingSchedule :session="s" @click.stop />
              <div v-if="s.secretsPendingRestart" class="row-resources" data-secrets-pending><span class="pending">secret variables change at the next restart</span></div>
              <div v-if="s.resources" class="row-resources" :class="{ 'wide-only': !s.resourcesPendingRestart }" data-session-resources title="Request / limit">{{ resourceSummary(s.resources) }}<span v-if="s.resourcesPendingRestart" class="pending" data-resources-pending> · applies at the next restart</span></div>
            </div>
            <div v-if="sessionCapabilities(s).canManage" class="row-actions" @click.stop>
              <button v-if="canPause(s)" type="button" class="act wide-only" title="Pause session" :aria-label="`Pause ${s.title}`" @click="$emit('pause', s.id)">❚❚</button>
              <button v-if="s.canResume" type="button" class="act wide-only" title="Resume session" :aria-label="`Resume ${s.title}`" @click="$emit('resume', s.id)">▶</button>
              <SessionMenu placement="sidebar" :label="`Actions for ${s.title}`" :attention="s.outdatedImage ? 'outdated image' : ''" data-row-menu>
                <template #trigger><span aria-hidden="true">⋯</span></template>
                <span v-if="s.outdatedImage" class="status">outdated image</span>
                <button v-if="canPause(s)" type="button" class="menu-item phone-only" data-menu-closes @click="$emit('pause', s.id)">Pause</button>
                <button v-if="s.canResume" type="button" class="menu-item phone-only" data-menu-closes @click="$emit('resume', s.id)">Resume</button>
                <button v-if="canConvert(s)" type="button" class="menu-item" data-menu-closes data-convert-action @click="toggleConvert(s.id)">Continue interactively</button>
                <button type="button" class="menu-item" data-menu-closes data-row-duplicate @click="$emit('duplicate', s.id)">Duplicate</button>
                <button type="button" class="menu-item" data-menu-closes data-row-edit @click="$emit('edit', s.id)">Edit</button>
                <button type="button" class="menu-item del" data-menu-closes data-row-delete @click="$emit('remove', s.id)">Delete</button>
              </SessionMenu>
            </div>
          </div>
          <ConvertSessionCard v-if="convertingId === s.id && canConvert(s)" :session="s" dismissible
            @converted="converted" @cancel="convertingId = null" />
        </template>
      </div>
    </div>
    <div v-if="!groups.length" class="empty">
      <p>{{ routines && !own.length ? 'No routines yet. A routine is a task an agent repeats on a schedule.' : own.length ? 'No sessions match.' : 'No sessions yet.' }}</p>
      <button class="primary" @click="$emit('new')">{{ routines ? 'New routine' : 'New task' }}</button>
    </div>
  </div>
</template>
<style scoped>
.sessions-page { flex: 1; min-width: 0; padding: 26px 28px; display: flex; flex-direction: column; gap: 18px; overflow-y: auto; }
.head { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
h2 { font-size: clamp(28px, 3vw, 38px); margin: 0; }
.sub { color: var(--muted); margin-top: 6px; }
.new { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; font-size: 15px; font-weight: 600; }
.controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 24px; }
.filters, .group-by { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gb-label { font-size: 13px; color: var(--muted); margin-right: 2px; }
.chip { font-size: 13px; font-weight: 600; padding: 5px 12px; border-radius: 999px; border: 1px solid transparent; background: none; color: var(--muted); }
.chip:hover { color: var(--text); background: var(--hover); }
.chip.filter { border-color: var(--border-2); }
.chip.on { background: var(--soft); color: var(--text); border-color: transparent; }
.query { align-self: flex-start; min-height: 32px; max-width: 100%; padding: 4px 12px; border: 0; border-radius: 999px; background: var(--soft); color: var(--text); font-size: 14px; overflow-wrap: anywhere; }
.group { display: flex; flex-direction: column; gap: 8px; }
.group-name { font-size: 13px; font-weight: 600; color: var(--muted); padding: 4px 2px 0; }
.row { padding: 12px 18px; display: flex; align-items: flex-start; gap: 14px; cursor: pointer; }
.row:first-child { border-radius: var(--radius-lg) var(--radius-lg) 0 0; }
.row:last-child { border-radius: 0 0 var(--radius-lg) var(--radius-lg); }
.row:only-child { border-radius: var(--radius-lg); }
.row + .row { border-top: 1px solid var(--border); }
.row:hover { background: var(--hover); }
.row.nested { padding-left: calc(18px + min(var(--nest), 4) * 16px); }
.row-main { flex: 1; min-width: 0; }
.row-title { display: block; max-width: 100%; min-height: 24px; padding: 0; border: 0; border-radius: 6px; background: none; color: var(--text); font-size: 16px; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
.row-title:hover { background: none; color: var(--text); text-decoration: underline; }
.row-status { display: flex; flex-wrap: wrap; gap: 0 12px; font-size: 14px; color: var(--muted); }
.st, .startup-failure { font-weight: 600; }
.startup-failure { color: var(--danger); }
.shared-by { color: var(--accent); overflow-wrap: anywhere; }
.row-desc, .row-repo, .row-resources { margin-top: 2px; font-size: 14px; color: var(--muted); overflow-wrap: anywhere; }
.row-resources { font-size: 13px; }
.row-resources .pending { color: var(--warn); }
.expires.soon { color: var(--warn); font-weight: 700; }
.row-actions { display: flex; align-items: center; gap: 4px; flex: none; cursor: default; }
.act { width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; font-size: 12px; border-radius: 8px; border: none; background: none; color: var(--muted); padding: 0; }
.act:hover { background: var(--panel-2); color: var(--text); }
.row-actions :deep(.menu-btn) { width: 32px; height: 32px; border: 0; background: none; color: var(--muted); }
.row-actions :deep(.menu-btn:is(:hover, [aria-expanded='true'])) { background: var(--panel-2); color: var(--text); }
.menu-item { min-height: 36px; padding: 6px 12px; border: 0; background: none; color: var(--text); font-size: 14px; font-weight: 500; text-align: left; }
.menu-item:is(:hover, :focus-visible) { background: var(--panel-2); }
.menu-item.del { color: var(--danger); }
.phone-only { display: none; }
.empty { margin: 40px auto; text-align: center; color: var(--muted); }
@media (pointer: coarse), (max-width: 760px) {
  .wide-only { display: none; }
  .phone-only { display: block; }
  .controls { flex-wrap: nowrap; gap: 12px; }
  .controls label { flex: 1; min-width: 0; margin: 0; font-size: 14px; }
  .controls select { min-height: 44px; margin-top: 4px; font-size: 16px; }
  .row { padding: 6px 4px 12px 14px; }
  .row :deep(.mark) { margin-top: 13px; }
  .row-title { min-height: 44px; min-width: 44px; }
  .query, .menu-item, .new { min-height: 44px; }
  .row-actions :deep(.menu-btn) { width: 44px; height: 44px; }
}
/* Below this width the bottom bar holds it, within reach of a thumb. */
@media (max-width: 760px) { .sessions-page { padding: 20px 16px; } .new { display: none; } }
</style>
