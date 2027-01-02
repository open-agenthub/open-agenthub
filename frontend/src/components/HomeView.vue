<script setup>
// The Inbox (#783): questions first, then what is running, whose turn it is and what ended.
import { computed, nextTick, ref, watch } from 'vue'
import { api } from '../api.js'
import NeedsYouInbox from './NeedsYouInbox.vue'
import SessionSearch from './SessionSearch.vue'
import SessionMark from './SessionMark.vue'
import { blockingItems, inboxHeadline, inboxSections } from '../lib/inbox.js'
import { sharedChatLines } from '../lib/shared-chats.js'
import { age } from '../lib/needs-you.js'
import { sessionStatus, statusWithAgent } from '../lib/status.js'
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
const headline = computed(() => inboxHeadline(asking.value, props.sessions.length, blockingItems(data.value).filter(item => !item.canAnswer).length))

const projectName = computed(() => Object.fromEntries(props.projects.map(p => [p.id, p.name])))
function where(s) {
  return [projectName.value[s.projectId], s.description].filter(Boolean).join(' · ')
}
// A project can have no session yet: switched on, it covers those that come later.
const sharedProjects = ref([])
let projectsAsked = 0
async function loadProjects() {
  const mine = ++projectsAsked
  try {
    const list = await api.sharedProjects()
    if (mine === projectsAsked) sharedProjects.value = list
  } catch { /* The sessions keep their own switches, so this is no error to show. */ }
}
watch(() => sections.value.shared.map(s => `${s.projectId} ${s.accessRole}`).sort().join(), loadProjects, { immediate: true })
const hasSubscription = computed(() => sharedProjects.value.length > 0 || sections.value.shared.some(s => typeof s.sendMessages === 'boolean'))
const messageLines = ref([])
watch(hasSubscription, async active => {
  messageLines.value = []
  if (!active) return
  try {
    messageLines.value = sharedChatLines(await api.sharedChats())
  } catch {
    messageLines.value = ['Could not check in which chats you get messages.']
  }
}, { immediate: true })

const savingMessages = ref(null)
const messageError = ref(null)
async function saveMessages(id, save) {
  if (savingMessages.value) return
  savingMessages.value = id
  messageError.value = null
  try {
    await save()
    emit('changed')
  } catch (error) {
    messageError.value = { id, text: error.message }
  } finally {
    savingMessages.value = null
  }
}
const toggleMessages = s => saveMessages(s.id, () => api.setSessionMessages(s.id, !s.sendMessages)).then(saveChosen)
const toggleProject = p => saveMessages(`project ${p.id}`, async () => {
  await api.setProjectMessages(p.id, !p.enabled)
  await loadProjects()
}).then(saveChosen)
// In a switched-on project there is a third choice: what the project sends. With the arrow keys a person passes through
// the choices faster than one is saved. The last one counts, so it stays here until it is saved and the list has it.
const chosen = ref({})
function chooseMessages(s, level) {
  chosen.value[s.id] = { level, saved: false }
  return saveChosen()
}
async function saveChosen() {
  while (!savingMessages.value) {
    const [id, choice] = Object.entries(chosen.value).find(([, c]) => !c.saved) ?? []
    if (!id) return
    await saveMessages(id, () => choice.level === 'questions' ? api.resetSessionMessages(id) : api.setSessionMessages(id, choice.level === 'all'))
    choice.saved = true
    // Not saved: show again what counts.
    if (messageError.value && chosen.value[id] === choice) delete chosen.value[id]
  }
}
watch(() => sections.value.shared, () => {
  for (const [id, choice] of Object.entries(chosen.value)) if (choice.saved) delete chosen.value[id]
})

function sharedLine(s) {
  return [statusWithAgent(s), s.accessRole, `shared by ${s.sharedBy}`, s.sharedViaProject ? `via project ${s.sharedViaProject}` : s.sharedViaGroup && `via group ${groupLabel(s.sharedViaGroup)}`].filter(Boolean).join(' · ')
}
// "Running" covers a session idle at its prompt, and the time is when somebody last used it (an
// unattended run: when it started). Neither is agent activity, so neither is called that.
function since(s) {
  if (s.waitingForFiles) return ''
  const value = age(s.lastActivityAt)
  return value && `${s.phase === 'Pending' ? 'Requested' : s.mode === 'Interactive' ? 'Last used' : 'Started'} ${value}${value === 'just now' ? '' : ' ago'}`
}
// Which session: titles repeat ("Session"), so whatever is about to be deleted also says where it
// belongs and when it was last active.
function ending(s) {
  const at = s.lastActivityAt ? new Date(s.lastActivityAt) : null
  const clock = at?.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return [s.phase === 'Failed' ? '' : 'Finished', clock && (s.phase === 'Failed' ? `last activity ${clock}` : clock), where(s)].filter(Boolean).join(' · ')
}
const lists = computed(() => [
  { key: 'yourTurn', title: 'Your turn', line: s => ['Waiting for your reply', s.sharedBy && `shared by ${s.sharedBy}`, where(s)].filter(Boolean).join(' · ') },
  { key: 'finished', title: 'Finished since yesterday', line: ending }
].map(list => ({ ...list, sessions: sections.value[list.key] })).filter(list => list.sessions.length))

// "See all" opens the list where it is: the sessions page has no filter for "since yesterday".
const expanded = ref(new Set())
const shown = (key, sessions) => expanded.value.has(key) ? sessions : sessions.slice(0, LIMIT)
function toggle(key) { const next = new Set(expanded.value); next.has(key) ? next.delete(key) : next.add(key); expanded.value = next }
const paused = computed(() => props.sessions.filter(s => sessionStatus(s) === 'Paused').length)

const showFailures = ref(false)
const removable = computed(() => sections.value.oldFailures.filter(s => sessionCapabilities(s).canManage))
// What the person was shown when they pressed Remove, and the only sessions a confirmation deletes.
// The live list grows with every poll; reading it on confirm deleted sessions nobody had seen.
const reviewed = ref(null)
const footer = ref(null)
const ids = sessions => sessions.map(s => s.id).sort().join()
const changed = computed(() => Boolean(reviewed.value) && ids(reviewed.value) !== ids(removable.value))
const focusIn = selector => nextTick(() => (footer.value?.querySelector(selector) || document.querySelector('[data-inbox-headline]'))?.focus())
function review() {
  reviewed.value = removable.value.length ? removable.value.map(s => ({ ...s })) : null
  // Cancel, not Delete: a second Enter must not confirm.
  void focusIn(reviewed.value ? '[data-old-failures-cancel]' : '[data-old-failures-show]')
}
function cancelRemove() {
  if (!reviewed.value) return
  reviewed.value = null
  void focusIn('[data-old-failures-remove]')
}
function toggleFailures() { showFailures.value = !showFailures.value; if (!showFailures.value) reviewed.value = null }
function removeOld() {
  if (!reviewed.value || changed.value) return
  const chosen = reviewed.value.map(s => s.id)
  reviewed.value = null
  emit('remove-many', chosen)
  document.querySelector('[data-inbox-headline]')?.focus()
}
</script>
<template>
  <div class="home">
    <header>
      <h2 class="headline" tabindex="-1" data-inbox-headline>{{ headline }}</h2>
      <SessionSearch v-model="query" class="find" :sessions="sessions" @select="$emit('select', $event)" />
    </header>
    <NeedsYouInbox :sessions="sessions" :needs-you="needsYou" @select="$emit('select', $event)" @changed="$emit('changed')" />
    <section v-if="!sessions.length" class="first" data-inbox-first>
      <p>Describe what should get done. The agent works on it here, asks when it needs you, and keeps going while you are away.</p>
      <button type="button" class="primary" @click="$emit('new')">New task</button>
    </section>
    <div v-else class="columns">
      <section data-inbox-section="running">
        <h3>Running or starting</h3>
        <button v-for="s in shown('running', sections.running)" :key="s.id" type="button" class="line pick" :data-home-session="s.id" @click="$emit('select', s.id)">
          <SessionMark :session="s" />
          <span class="text"><span class="name">{{ s.title }}</span><span class="sub">{{ [statusWithAgent(s), where(s)].filter(Boolean).join(' · ') }}</span></span>
          <span v-if="since(s)" class="when">{{ since(s) }}</span>
        </button>
        <p v-if="!sections.running.length" class="none">{{ asking || sections.yourTurn.length ? 'No other session of yours is running or starting.' : 'None of your sessions is running or starting.' }}</p>
        <button v-if="sections.running.length > LIMIT" type="button" class="more" :aria-expanded="expanded.has('running') ? 'true' : 'false'" data-more="running" @click="toggle('running')">{{ expanded.has('running') ? 'Show fewer' : `See all ${sections.running.length}` }}</button>
        <button v-if="paused" type="button" class="more" data-inbox-paused @click="$emit('sessions', 'Paused')">{{ paused }} paused</button>
      </section>
      <div class="column">
        <section v-for="list in lists" :key="list.key" :data-inbox-section="list.key">
          <h3>{{ list.title }}</h3>
          <div v-for="s in shown(list.key, list.sessions)" :key="s.id" class="line" :data-home-session="s.id">
            <SessionMark :session="s" />
            <span class="text"><span class="name">{{ s.title }}</span><span v-if="s.phase === 'Failed'" class="sub failed reason" data-failure-reason>{{ s.failureReason || 'Failed' }}</span><span class="sub" :title="list.line(s)">{{ list.line(s) }}</span></span>
            <button type="button" class="soft" :aria-label="`Open ${s.title}`" @click="$emit('select', s.id)">Open</button>
          </div>
          <button v-if="list.sessions.length > LIMIT" type="button" class="more" :aria-expanded="expanded.has(list.key) ? 'true' : 'false'" :data-more="list.key" @click="toggle(list.key)">{{ expanded.has(list.key) ? 'Show fewer' : `See all ${list.sessions.length}` }}</button>
        </section>
        <section v-if="sections.shared.length || sharedProjects.length" data-home-shared>
          <h3>Shared with you</h3>
          <p v-for="line in messageLines" :key="line" class="sub wrap" data-shared-chats>{{ line }}</p>
          <div v-for="p in sharedProjects" :key="p.id" class="shared" :data-shared-project="p.id">
            <span class="line"><span class="text"><span :id="`project-messages-${p.id}`" class="name wrap">Questions and failures from all sessions in {{ p.name }}</span><span :id="`project-owner-${p.id}`" class="sub wrap">Project shared by {{ p.owner }}. Later sessions are included.</span></span></span>
            <button type="button" class="soft" role="switch" :aria-labelledby="`project-messages-${p.id}`" :aria-describedby="`project-owner-${p.id}`"
              :aria-checked="p.enabled" :aria-disabled="!!savingMessages" @click="toggleProject(p)">Send me these · {{ p.enabled ? 'On' : 'Off' }}</button>
            <span v-if="messageError?.id === `project ${p.id}`" role="alert" class="sub failed wrap">{{ messageError.text }}</span>
          </div>
          <div v-for="s in sections.shared" :key="s.id" class="shared">
            <button type="button" class="line pick" :data-home-session="s.id" @click="$emit('select', s.id)">
              <SessionMark :session="s" />
              <span class="text"><span class="name">{{ s.title }}</span><span class="sub" :title="sharedLine(s)">{{ sharedLine(s) }}</span></span>
            </button>
            <label v-if="s.projectMessages" class="level">Messages
              <select :value="chosen[s.id]?.level ?? s.messages" :aria-label="`Messages for ${s.title}`" @change="chooseMessages(s, $event.target.value)">
                <option value="questions">Questions and failures</option>
                <option value="all">Everything</option>
                <option value="none">Nothing</option>
              </select>
            </label>
            <button v-else-if="typeof s.sendMessages === 'boolean'" type="button" class="soft" role="switch"
              :aria-label="`Send me messages for ${s.title}`" :aria-checked="s.sendMessages"
              :aria-disabled="!!savingMessages" @click="toggleMessages(s)">
              Send me messages · {{ s.sendMessages ? 'On' : 'Off' }}
            </button>
            <span v-if="messageError?.id === s.id" role="alert" class="sub failed wrap">{{ messageError.text }}</span>
          </div>
        </section>
        <section v-if="!lists.length && !sections.shared.length" data-inbox-section="finished"><h3>Finished since yesterday</h3><p class="none">Nothing finished since yesterday.</p></section>
      </div>
    </div>
    <footer v-if="sections.oldFailures.length || reviewed" ref="footer" class="old" data-inbox-old-failures @keydown.esc="cancelRemove">
      <div class="old-head">
        <span>{{ sections.oldFailures.length === 1 ? 'One older session has' : `${sections.oldFailures.length} older sessions have` }} failed.</span>
        <span class="old-actions">
          <button type="button" class="link" :aria-expanded="showFailures ? 'true' : 'false'" data-old-failures-show @click="toggleFailures">{{ showFailures ? 'Hide' : 'See what failed' }}</button>
          <button v-if="removable.length" type="button" class="link" data-old-failures-remove :aria-expanded="reviewed ? 'true' : 'false'" @click="review">Remove{{ removable.length > 1 ? ` all ${removable.length}` : '' }}</button>
        </span>
      </div>
      <!-- Right under the button that asks, with what it is about: at the end of an opened list it was
           below the screen. -->
      <div v-if="reviewed" class="confirm" role="alertdialog" aria-labelledby="old-failures-question" aria-describedby="old-failures-list" data-old-failures-confirm>
        <strong id="old-failures-question">Delete {{ reviewed.length === 1 ? 'this session' : `these ${reviewed.length} sessions` }}?</strong>
        <ul id="old-failures-list" tabindex="0" aria-label="Sessions to delete"><li v-for="s in reviewed" :key="s.id" :data-review="s.id"><span class="name">{{ s.title }}</span><span class="sub wrap">{{ [ending(s), `created ${new Date(s.createdAt || s.lastActivityAt).toLocaleDateString()}`].filter(Boolean).join(' · ') }}</span></li></ul>
        <p v-if="changed" role="alert" class="changed">The list has changed since you opened this. <button type="button" class="link" data-old-failures-again @click="review">Check it again</button></p>
        <p v-else>Conversations and files are deleted too. This cannot be undone.</p>
        <div class="confirm-actions">
          <button type="button" class="danger" :disabled="changed" data-old-failures-confirm-yes @click="removeOld">Delete {{ reviewed.length === 1 ? 'session' : `${reviewed.length} sessions` }}</button>
          <button type="button" data-old-failures-cancel @click="cancelRemove">Cancel</button>
        </div>
      </div>
      <div v-if="showFailures">
        <div v-for="s in sections.oldFailures" :key="s.id" class="line">
          <span class="text"><span class="name">{{ s.title }}</span><span class="sub failed reason">{{ s.failureReason || 'Failed' }}</span><span class="sub wrap">{{ ending(s) }}</span></span>
          <button type="button" class="soft" :aria-label="`Open ${s.title}`" @click="$emit('select', s.id)">Open</button>
        </div>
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
.shared { display: flex; flex-wrap: wrap; align-items: center; column-gap: 14px; border-top: 1px solid var(--border); }
.shared .line { flex: 1 1 280px; min-width: 0; border-top: 0; }
.shared .soft, .level { margin-block: 4px; }
.level { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 15px; }
.level select { min-height: 40px; max-width: 100%; }
.level select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.line.pick:hover .name { text-decoration: underline; }
.text { flex: 1; min-width: 0; }
.name, .sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.name { font-size: 16px; font-weight: 600; }
.sub { color: var(--muted); font-size: 15px; }
.sub.failed { color: var(--danger); }
.sub.wrap, .name.wrap { white-space: normal; overflow-wrap: anywhere; }
/* Why it failed is the point of the row, and a tooltip does not exist on a phone. Four lines; the
   session page has the whole log. */
.reason { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; white-space: pre-line; overflow-wrap: anywhere; }
.headline:focus { outline: none; }
.when { flex: none; color: var(--muted); font-size: 14px; }
.soft { flex: none; min-height: 40px; border: 0; border-radius: 10px; background: var(--sidebar); color: var(--text); font-size: 15px; }
.soft:hover { background: var(--soft); }
.more, .link { min-width: 24px; min-height: 40px; border: 0; background: none; color: var(--accent); font-size: 15px; }
.more { padding-left: 0; }
[data-inbox-paused] { color: var(--muted); }
.link:hover, .more:hover { background: none; color: var(--accent-2); text-decoration: underline; }
.none { margin: 0; padding: 14px 0; border-top: 1px solid var(--border); color: var(--muted); }
.first { max-width: 620px; font-size: 17px; }
.first p { margin: 0 0 18px; color: var(--muted); }
.old { margin-top: auto; padding: 10px 18px; border-radius: 14px; background: var(--sidebar); }
.old .soft { background: var(--bg); }
.old-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 20px; }
.confirm { padding: 14px 0; border-top: 1px solid var(--border); }
.confirm ul { max-height: 190px; margin: 8px 0; padding: 0; overflow-y: auto; list-style: none; }
.confirm li { padding: 6px 0; } .confirm .name { white-space: normal; overflow-wrap: anywhere; }
.confirm p { margin: 0 0 10px; } .confirm .changed { color: var(--danger); }
.confirm-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.confirm-actions button { min-height: 40px; }
.confirm .danger { border-color: var(--danger); color: var(--danger); }
@media (pointer: coarse), (max-width: 760px) {
  .soft, .more, .link, .confirm button, .level select { min-width: 44px; min-height: 44px; }
}
@media (max-width: 760px) { .home { padding-block: 24px; gap: 24px; } /* The bottom bar has the search there, next to New task. */ .find { display: none; } }
</style>
