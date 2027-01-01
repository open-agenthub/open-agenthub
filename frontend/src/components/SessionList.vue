<script setup>
import SessionMenu from './workspace/SessionMenu.vue'
import SessionIcon from './SessionIcon.vue'
import SessionMark from './SessionMark.vue'
import { canPause, modeLabel, sessionLine } from '../lib/status.js'
import { sessionCapabilities } from '../lib/access.js'
import { authLabel } from '../lib/agent.js'
import { deletesIn, deletesSoon, deletesWhen } from '../lib/expiry.js'
import { useClock } from '../lib/clock.js'
import { groupLabel } from '../lib/groups.js'
import { inject, nextTick, ref, watch } from 'vue'

const moreActions = [
  ['organize', 'Organize session'], ['duplicate', 'Duplicate session'], ['edit', 'Edit session'],
  ['share', 'Share session'], ['remove', 'Delete session']
]
const props = defineProps({ sessions: Array, active: String })
defineEmits(['select', 'remove', 'resume', 'pause', 'edit', 'duplicate', 'share', 'organize', 'drag-session', 'drop-session'])

const now = useClock()
const asking = inject('sessionsAsking', ref(new Set()))
function hasProblem(s) { return Boolean(s.failureReason || s.secretsWithdrawn || s.scheduleSecretsOutdated || s.scheduleMoveUnfinished || s.scheduleState === 'missing') }
const isShared = s => Boolean(s.accessRole) && s.accessRole !== 'Owner'
function access(s) {
  if (!isShared(s)) return ''
  return [`${s.accessRole}, shared by ${s.sharedBy}`, s.sharedViaProject ? `via project ${s.sharedViaProject}` : s.sharedViaGroup && `via group ${groupLabel(s.sharedViaGroup)}`].filter(Boolean).join(' ')
}
function details(s) {
  return [s.title, access(s), s.description, [modeLabel(s.mode), s.agent && (s.authMode ? `${s.agent} / ${authLabel(s.authMode)}` : s.agent)].filter(Boolean).join(' · '),
    s.schedule && `${s.schedule} ${s.timeZone || 'Etc/UTC'}`, deletesWhen(s, now.value)].filter(Boolean).join('\n')
}

// A session picked near the bottom of the sidebar grows by its actions on a touch screen; without
// this the new lines, the very reason for the tap, sat below the fold of the drawer.
const list = ref(null)
watch(() => props.active, id => {
  if (id) void nextTick(() => [...(list.value?.children || [])].find(row => row.dataset.sessionRow === id)?.scrollIntoView?.({ block: 'nearest' }))
}, { immediate: true })
</script>
<template>
  <ul ref="list" class="list"><li v-for="s in sessions" :key="s.id" :class="{ active: s.id === active, nested: s.nestDepth > 0 }" :style="s.nestDepth ? { '--nest': s.nestDepth } : null" :data-session-row="s.id" :data-child-of="s.nestDepth ? s.parentSessionId : null" :draggable="sessionCapabilities(s).canManage" @dragstart="$emit('drag-session', $event, s.id)" @dragover.prevent @drop.stop.prevent="$emit('drop-session', $event, s)" @click="$emit('select', s.id)">
    <SessionMark :session="s" />
    <div class="info">
      <!-- The row takes the click; this button is its keyboard stop. Where only the selected row
           shows actions, a row had no focusable element left and could not be reached with Tab. -->
      <div class="title"><button type="button" class="pick" :title="details(s)" :aria-current="s.id === active ? 'true' : null" data-session-pick>{{ s.title }}</button></div>
      <!-- Only a marker: the full diagnostic wrapped over a dozen lines here and pushed the other
           sessions out of view. The selected session's Workspace shows it in full.
           A reason alone does not mean the session never started: running out of memory after hours leaves
           one too. And a pod that still tries to pull its image has one without having failed. -->
      <div v-if="s.failureReason" class="startup-failure" data-session-failure-marker>{{ s.phase === 'Failed' ? 'Failed' : 'Cannot start' }} · open for details</div>
      <div v-if="s.scheduleState === 'missing'" class="startup-failure" data-schedule-missing>No schedule · does not run</div>
      <div v-if="s.secretsWithdrawn" class="startup-failure" data-secrets-withdrawn>Secrets withdrawn · open to retry</div>
      <div v-if="s.scheduleSecretsOutdated" class="startup-failure" data-schedule-secrets-outdated>Schedule secrets outdated · open to update</div>
      <div v-if="s.scheduleMoveUnfinished" class="startup-failure" data-schedule-move-unfinished>Move unfinished · schedule paused</div>
      <!-- One line (#783): schedule and description made a list of six sessions fill the sidebar; All sessions
           shows them, and the row's tooltip names them. The status comes first and the mode (#872) next, so a
           narrow sidebar cuts the agent, then the mode. -->
      <!-- The role comes first and also next to a problem: it decides what the person may do about it, and
           the end of the line is what a long group name cuts off. -->
      <div class="meta"><span v-if="isShared(s)" data-session-role>{{ s.accessRole }}</span><span v-if="!hasProblem(s)" data-session-line>{{ isShared(s) ? ' · ' : '' }}{{ sessionLine(s, undefined, asking.has(s.id)) }}</span><span v-if="s.mode" data-session-mode>{{ isShared(s) || !hasProblem(s) ? ' · ' : '' }}{{ modeLabel(s.mode) }}</span><span v-if="s.agent && !s.waitingForFiles && s.phase === 'Running' && !hasProblem(s)" data-session-agent> · {{ s.agent }}</span><span v-if="s.sharedBy"> · by {{ s.sharedBy }}</span><span v-if="s.sharedViaProject" data-shared-via-project> · via project {{ s.sharedViaProject }}</span><span v-else-if="s.sharedViaGroup" data-shared-via-group> · via group {{ groupLabel(s.sharedViaGroup) }}</span><span v-if="s.parentTitle" :title="'Child of ' + s.parentTitle" data-child-marker> · child of {{ s.parentTitle }}</span></div>
      <!-- Auto-delete takes the session away, so near its end it has a line of its own that is not cut off. -->
      <div v-if="deletesSoon(s, now)" class="meta expires" data-expires-at>{{ deletesIn(s, now) }}</div>
    </div>
    <span v-if="sessionCapabilities(s).canManage" class="acts">
      <button class="act touch" title="Organize session" aria-label="Organize session" @click.stop="$emit('organize', s.id)">⋮</button>
      <button v-if="canPause(s)" class="act" title="Pause session" aria-label="Pause session" @click.stop="$emit('pause', s.id)">❚❚</button>
      <span v-if="s.outdatedImage" class="status touch">outdated image</span>
      <button v-if="s.canResume" class="act" title="Resume session" aria-label="Resume session" @click.stop="$emit('resume', s.id)">▶</button>
      <button class="act touch" title="Duplicate session" @click.stop="$emit('duplicate', s.id)" aria-label="Duplicate session"><SessionIcon name="duplicate" /></button>
      <button class="act touch" title="Edit session" aria-label="Edit session" @click.stop="$emit('edit', s.id)"><span aria-hidden="true">✎</span></button>
      <button class="act touch" title="Share session" aria-label="Share session" @click.stop="$emit('share', s.id)"><span aria-hidden="true">↗</span></button>
      <!-- A ✕ read as "close" on a touch screen, where there is no tooltip to say otherwise. -->
      <button class="act del touch" title="Delete session" aria-label="Delete session" @click.stop="$emit('remove', s.id)"><SessionIcon name="delete" /></button>
      <SessionMenu class="more" placement="sidebar" label="More session actions"
        :attention="s.outdatedImage ? 'outdated image' : ''" @click.stop>
        <span v-if="s.outdatedImage" class="status">outdated image</span>
        <button v-for="[action, label] in moreActions" :key="action" type="button" class="menu-item"
          :class="{ del: action === 'remove' }" :aria-label="label" data-menu-closes @click="$emit(action, s.id)">{{ label }}</button>
      </SessionMenu>
    </span>
  </li><li v-if="!sessions.length" class="none">No sessions yet.</li></ul>
</template>
<style scoped>
.startup-failure { color: var(--danger); font-size: 13px; margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list { list-style: none; margin: 0; padding: 0 0 4px; }
.list li { position: relative; display: flex; align-items: flex-start; gap: 11px; padding: 7px 6px 7px 12px; border-radius: 10px; margin-bottom: 1px; cursor: pointer; --row-bg: var(--sidebar); }
.list li:hover, .list li:focus-within { --row-bg: color-mix(in srgb, var(--soft) 45%, var(--sidebar)); background: var(--row-bg); }
.list li.active { --row-bg: var(--soft); background: var(--row-bg); }
.info { flex: 1; min-width: 0; }
.title { font-size: 15px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick { display: block; width: 100%; padding: 0; border: 0; background: none; color: inherit; font: inherit; font-weight: inherit; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.pick:hover { border: 0; background: none; }
.pick:focus-visible { outline-offset: -2px; }
.meta { font-size: 13px; color: var(--muted); margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Children of a shared session sit under it (#410); capped so a deep chain keeps its title. */
.list li.nested { padding-left: calc(12px + min(var(--nest), 4) * 12px); }
.expires { color: var(--warn); font-weight: 700; }
/* Idle rows need the full width (#179), the selected one too: room kept for controls nobody sees
   cut the agent off its line. Bring the controls into flow before revealing
   them, and hide them immediately on exit so they never fade over the expanding text (#678). */
.acts { position: absolute; right: 6px; display: flex; gap: 1px; opacity: 0; pointer-events: none; }
li:hover .acts, li:focus-within .acts { position: static; }
.acts .touch { display: none; }
.more :deep(.menu-btn) { width: 24px; height: 24px; border-radius: 6px; border: 0; background: none; color: var(--muted-3); }
.more :deep(.menu-btn:hover) { background: var(--border-2); color: var(--text); }
.more :deep(.panel) { min-width: max-content; }
.menu-item { padding: 7px 10px; text-align: left; border: none; background: none; color: var(--text); font-size: 12px; }
.menu-item:hover, .menu-item:focus-visible { background: var(--panel-2); }
.menu-item.del { color: var(--danger); }
li:hover .acts, li:focus-within .acts { opacity: 1; pointer-events: auto; transition: opacity .12s; }
/* 24 px, the pointer target minimum (#654); 44 px where the row is touched (below). */
.act { width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; font-size: 10px; border-radius: 6px; border: none; background: none; color: var(--muted-3); padding: 0; font-weight: 400; }
.act:hover { background: var(--border-2); color: var(--text); }
/* The rounded corners are not hit-tested, so without this square a tap or click near a corner
   of the promised target fell through to the row and selected the session instead. */
.act { position: relative; }
.act::before, .more :deep(.menu-btn)::before { content: ''; position: absolute; inset: 0; }
.act.del:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); color: var(--danger); }
/* A touch screen, or the phone's navigation drawer: these are tapped, not pointed at, and with
   no hover the selected row is the only way to reach them. Floated over the row as above, seven
   44 px targets were wider than the sidebar and covered the whole title and status, so the
   selected session showed only icons (#675). Here they wrap onto their own lines under the
   title, as the project's controls do, and only the selected row has them: a row grows when it
   is tapped, never under a pointer. */
@media (hover: none), (max-width: 760px) {
  .list li { flex-wrap: wrap; row-gap: 2px; }
  .acts { flex-wrap: wrap; width: 100%; transition: none; }
  .acts .more { display: none; }
  .acts .touch { display: flex; }
  li:not(.active) .acts { display: none; }
  li.active .acts { position: static; opacity: 1; pointer-events: auto; }
  .act { width: 44px; height: 44px; font-size: 13px; }
}
.none { color: var(--muted-3); font-size: 12px; padding: 8px; cursor: default; }
.none:hover { background: none; }
</style>
