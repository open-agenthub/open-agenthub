<script setup>
// The Inbox (#783): questions first, then what is running, whose turn it is and what ended.
import { computed, ref } from 'vue'
import NeedsYouInbox from './NeedsYouInbox.vue'
import SessionSearch from './SessionSearch.vue'
import SessionMark from './SessionMark.vue'
import { blockingItems, inboxHeadline, inboxSections } from '../lib/inbox.js'
import { age } from '../lib/needs-you.js'
import { sessionStatus } from '../lib/status.js'
import { sessionCapabilities } from '../lib/access.js'
import { groupLabel } from '../lib/groups.js'

const props = defineProps({
  sessions: { type: Array, default: () => [] },
  projects: { type: Array, default: () => [] },
  needsYou: { type: Object, default: () => ({ decisions: [], approvals: [] }) }
})
const emit = defineEmits(['select', 'sessions', 'new', 'changed', 'remove-many'])

const LIMIT = 6
const query = ref('')
const data = computed(() => ({ sessions: props.sessions, ...props.needsYou }))
const sections = computed(() => inboxSections(data.value))
const asking = computed(() => new Set(blockingItems(data.value).filter(item => item.canAnswer).map(item => item.sessionId)).size)
const headline = computed(() => inboxHeadline(asking.value, props.sessions.length))

const projectName = computed(() => Object.fromEntries(props.projects.map(p => [p.id, p.name])))
function where(s) {
  return [projectName.value[s.projectId], s.description].filter(Boolean).join(' · ')
}
function sharedLine(s) {
  return [sessionStatus(s), s.accessRole, `shared by ${s.sharedBy}`, s.sharedViaProject ? `via project ${s.sharedViaProject}` : s.sharedViaGroup && `via group ${groupLabel(s.sharedViaGroup)}`].filter(Boolean).join(' · ')
}
// "Running" covers a session idle at its prompt, and the time is when somebody last used it (an
// unattended run: when it started). Neither is agent activity, so neither is called that.
function since(s) {
  const value = age(s.lastActivityAt)
  return value && `${s.mode === 'Interactive' ? 'Last used' : 'Started'} ${value}${value === 'just now' ? '' : ' ago'}`
}
function ending(s) {
  const at = s.lastActivityAt ? new Date(s.lastActivityAt) : null
  const clock = at?.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return [s.phase === 'Failed' ? s.failureReason || 'Failed' : 'Finished', clock && (s.phase === 'Failed' ? `last activity ${clock}` : clock), where(s)].filter(Boolean).join(' · ')
}
const lists = computed(() => [
  { key: 'yourTurn', title: 'Your turn', line: s => ['Waiting for your reply', s.sharedBy && `shared by ${s.sharedBy}`, where(s)].filter(Boolean).join(' · ') },
  { key: 'finished', title: 'Finished since yesterday', line: ending }
].map(list => ({ ...list, sessions: sections.value[list.key] })).filter(list => list.sessions.length))

const showFailures = ref(false)
const confirming = ref(false)
const removable = computed(() => sections.value.oldFailures.filter(s => sessionCapabilities(s).canManage))
function removeOld() {
  confirming.value = false
  emit('remove-many', removable.value.map(s => s.id))
}
</script>
<template>
  <div class="home">
    <header>
      <h2 class="headline" data-inbox-headline>{{ headline }}</h2>
      <SessionSearch v-model="query" class="find" :sessions="sessions" @select="$emit('select', $event)" />
    </header>
    <NeedsYouInbox :sessions="sessions" :needs-you="needsYou" @select="$emit('select', $event)" @changed="$emit('changed')" />
    <section v-if="!sessions.length" class="first" data-inbox-first>
      <p>Describe what should get done. The agent works on it here, asks when it needs you, and keeps going while you are away.</p>
      <button type="button" class="primary" @click="$emit('new')">New task</button>
    </section>
    <div v-else class="columns">
      <section data-inbox-section="running">
        <h3>Running now</h3>
        <button v-for="s in sections.running.slice(0, LIMIT)" :key="s.id" type="button" class="line pick" :data-home-session="s.id" @click="$emit('select', s.id)">
          <SessionMark :session="s" />
          <span class="text"><span class="name">{{ s.title }}</span><span class="sub">{{ [sessionStatus(s), where(s)].filter(Boolean).join(' · ') }}</span></span>
          <span v-if="since(s)" class="when">{{ since(s) }}</span>
        </button>
        <p v-if="!sections.running.length" class="none">No agent is running.</p>
        <button v-if="sections.running.length > LIMIT" type="button" class="more" @click="$emit('sessions', 'Running')">See all {{ sections.running.length }}</button>
      </section>
      <div class="column">
        <section v-for="list in lists" :key="list.key" :data-inbox-section="list.key">
          <h3>{{ list.title }}</h3>
          <div v-for="s in list.sessions.slice(0, LIMIT)" :key="s.id" class="line" :data-home-session="s.id">
            <SessionMark :session="s" />
            <span class="text"><span class="name">{{ s.title }}</span><span class="sub" :class="{ failed: s.phase === 'Failed' }" :title="list.line(s)">{{ list.line(s) }}</span></span>
            <button type="button" class="soft" :aria-label="`Open ${s.title}`" @click="$emit('select', s.id)">Open</button>
          </div>
          <button v-if="list.sessions.length > LIMIT" type="button" class="more" @click="$emit('sessions', list.key === 'yourTurn' ? 'Waiting' : 'All')">See all {{ list.sessions.length }}</button>
        </section>
        <section v-if="sections.shared.length" data-home-shared>
          <h3>Shared with you</h3>
          <button v-for="s in sections.shared" :key="s.id" type="button" class="line pick" :data-home-session="s.id" @click="$emit('select', s.id)">
            <SessionMark :session="s" />
            <span class="text"><span class="name">{{ s.title }}</span><span class="sub" :title="sharedLine(s)">{{ sharedLine(s) }}</span></span>
          </button>
        </section>
        <section v-if="!lists.length && !sections.shared.length" data-inbox-section="finished"><h3>Finished since yesterday</h3><p class="none">Nothing finished since yesterday.</p></section>
      </div>
    </div>
    <footer v-if="sections.oldFailures.length" class="old" data-inbox-old-failures>
      <div class="old-head">
        <span>{{ sections.oldFailures.length === 1 ? 'One older session has' : `${sections.oldFailures.length} older sessions have` }} failed.</span>
        <span class="old-actions">
          <button type="button" class="link" :aria-expanded="showFailures ? 'true' : 'false'" data-old-failures-show @click="showFailures = !showFailures">{{ showFailures ? 'Hide' : 'See what failed' }}</button>
          <button v-if="removable.length" type="button" class="link" data-old-failures-remove @click="confirming = true; showFailures = true">Remove{{ removable.length > 1 ? ` all ${removable.length}` : '' }}</button>
        </span>
      </div>
      <div v-if="showFailures">
        <div v-for="s in sections.oldFailures" :key="s.id" class="line">
          <span class="text"><span class="name">{{ s.title }}</span><span class="sub wrap">{{ ending(s) }}</span></span>
          <button type="button" class="soft" :aria-label="`Open ${s.title}`" @click="$emit('select', s.id)">Open</button>
        </div>
      </div>
      <div v-if="confirming" class="confirm" role="alertdialog" aria-labelledby="old-failures-question" data-old-failures-confirm @keydown.esc="confirming = false">
        <span id="old-failures-question">Delete {{ removable.map(s => `“${s.title}”`).join(', ') }}? Conversations and files are deleted too. This cannot be undone.</span>
        <button type="button" class="danger" data-old-failures-confirm-yes @click="removeOld">Delete {{ removable.length === 1 ? 'session' : `${removable.length} sessions` }}</button>
        <button type="button" @click="confirming = false">Cancel</button>
      </div>
    </footer>
  </div>
</template>
<style scoped>
.home { flex: 1; min-width: 0; padding: 44px clamp(18px, 4vw, 56px) 40px; display: flex; flex-direction: column; gap: 32px; overflow-y: auto; }
header { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; }
.headline { margin: 0; font-size: clamp(30px, 3.4vw, 46px); line-height: 1.05; }
.find { flex: 0 1 280px; }
.find :deep(.search) { min-height: 44px; box-sizing: border-box; border-color: transparent; background: var(--sidebar); }
.find :deep(.search:focus-within) { border-color: var(--accent); }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(400px, 100%), 1fr)); gap: 32px 40px; align-items: start; }
.column { display: flex; flex-direction: column; gap: 32px; min-width: 0; }
section { min-width: 0; }
h3 { margin: 0 0 8px; font-size: 22px; }
.line { display: flex; align-items: center; gap: 14px; width: 100%; box-sizing: border-box; min-height: 68px; padding: 12px 0; border: 0; border-top: 1px solid var(--border); border-radius: 0; background: none; color: var(--text); font: inherit; text-align: left; }
.line.pick:hover .name { text-decoration: underline; }
.text { flex: 1; min-width: 0; }
.name, .sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.name { font-size: 16px; font-weight: 600; }
.sub { color: var(--muted); font-size: 15px; }
.sub.failed { color: var(--danger); }
.sub.wrap { white-space: normal; overflow-wrap: anywhere; }
.when { flex: none; color: var(--muted); font-size: 14px; }
.soft { flex: none; min-height: 40px; border: 0; border-radius: 10px; background: var(--sidebar); color: var(--text); font-size: 15px; }
.soft:hover { background: var(--soft); }
.more, .link { min-height: 40px; border: 0; background: none; color: var(--accent); font-size: 15px; }
.more { padding-left: 0; }
.link:hover, .more:hover { background: none; color: var(--accent-2); text-decoration: underline; }
.none { margin: 0; padding: 14px 0; border-top: 1px solid var(--border); color: var(--muted); }
.first { max-width: 620px; font-size: 17px; }
.first p { margin: 0 0 18px; color: var(--muted); }
.old { margin-top: auto; padding: 10px 18px; border-radius: 14px; background: var(--sidebar); }
.old .soft { background: var(--bg); }
.old-head, .confirm { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 20px; }
.confirm { justify-content: flex-start; gap: 10px; padding: 12px 0; border-top: 1px solid var(--border); }
.confirm span { flex: 1 1 260px; overflow-wrap: anywhere; }
.confirm .danger { border-color: var(--danger); color: var(--danger); }
@media (pointer: coarse), (max-width: 760px) {
  .soft, .more, .link, .confirm button, .find :deep(input) { min-height: 44px; }
  .find :deep(input) { font-size: 16px; }
}
@media (max-width: 760px) { .home { padding-block: 24px; gap: 24px; } .find { flex-basis: 100%; } }
</style>
