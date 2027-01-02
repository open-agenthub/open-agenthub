<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from '../api.js'
import { initials } from '../lib/text.js'
import { isLicenseError } from '../lib/license.js'
import { gitPatHosts, gitPatName, gitPatSelectionFor } from '../lib/agent.js'
import LicenseGate from './LicenseGate.vue'
import BlockedServers from './BlockedServers.vue'
import RecipientPicker from './RecipientPicker.vue'
import { foundByText } from '../lib/recipients.js'
import { groupLabel, groupName, groupSource } from '../lib/groups.js'

// Which git identity the session pushes with (issue #132). Shared work usually belongs under a
// group or project token rather than the owner's personal one, and this is the moment the owner
// decides who it is shared with — so the dialog says which token is in use and offers the switch
// here rather than in the session settings. Collaborators never see a token, only the owner does
// this, and only labels and hosts are shown.
const gitPats = ref([])
const gitIds = ref(null)
const gitDraft = ref({})
const gitNote = ref('')
const gitBusy = ref(false)
const gitHosts = computed(() => gitPatHosts(gitPats.value))
const gitInUse = computed(() => {
  const chosen = gitPatSelectionFor(gitIds.value, gitPats.value)
  return gitPats.value.filter(pat => chosen.includes(pat.id))
})
const gitDraftIds = computed(() => Object.values(gitDraft.value).filter(Boolean))
const gitChanged = computed(() => {
  const inUse = gitInUse.value.map(pat => pat.id)
  return gitDraftIds.value.length !== inUse.length || gitDraftIds.value.some(id => !inUse.includes(id))
})
function resetGitDraft() {
  gitDraft.value = Object.fromEntries(gitHosts.value.map(group =>
    [group.host, group.tokens.find(pat => gitInUse.value.includes(pat))?.id || '']))
}
async function loadGit() {
  gitIds.value = Array.isArray(props.session.gitPatIds) ? props.session.gitPatIds : null
  try { gitPats.value = (await api.getCredentialStatus())?.gitPats || [] } catch { gitPats.value = [] }
  resetGitDraft()
}
async function applyGit() {
  gitBusy.value = true; gitNote.value = ''; error.value = ''
  try {
    const result = await api.switchSessionGitPats(props.session.id, gitDraftIds.value)
    gitIds.value = Array.isArray(result?.session?.gitPatIds) ? result.session.gitPatIds : gitDraftIds.value
    gitNote.value = result?.appliedNow ? 'Switched — the next push already uses it.' : 'Saved — applies at the next start or resume.'
    resetGitDraft()
  } catch (e) {
    error.value = String(e.message || e)
  } finally {
    gitBusy.value = false
  }
}

const props = defineProps({ session: Object, embedded: { type: Boolean, default: false } })
const emit = defineEmits(['close'])
const data = ref({ users: [], links: [], policy: { blockedServers: [], blockedTools: [] } })
const recipient = ref('')
const recipientOptions = ref([])
const recipientChoice = ref(null)
// Groups the owner may share with (#754): by default every group of the instance, the owner's own
// first (docs/session-sharing.md). The backend filters, because the list is no longer short or
// fixed per owner; it answers at most 20 names. Each suggestion names its source: an AgentHub group
// and an identity-provider group of the same name are different groups and different grants.
const matchingGroups = ref([])
const recipientSuggestions = computed(() => [
  ...recipientOptions.value.map(person =>
    ({ value: person.username, label: person.displayName || person.username, detail: `Username: ${person.username}`, foundBy: person.foundBy, kind: 'user', key: `user:${person.username}` })),
  ...matchingGroups.value.map(group => ({ value: group, label: groupLabel(group), detail: 'Group', kind: 'group', key: `group:${group}` }))
])
const recipientBusy = ref(false)
const recipientChecked = ref(false)
let recipientGeneration = 0
let recipientTimer
let groupGeneration = 0
let groupTimer
watch(recipient, value => {
  clearTimeout(groupTimer)
  groupTimer = setTimeout(() => loadGroups(value.trim()), 200)
})
watch(recipient, value => {
  const generation = ++recipientGeneration
  clearTimeout(recipientTimer)
  recipientOptions.value = []
  recipientChecked.value = false
  recipientBusy.value = false
  if (!value.trim()) return
  recipientBusy.value = true
  recipientTimer = setTimeout(async () => {
    try {
      const options = await api.findShareRecipients(props.session.id, value.trim())
      if (generation === recipientGeneration) { recipientOptions.value = options; recipientChecked.value = true }
    } catch (e) {
      if (generation === recipientGeneration) error.value = String(e.message || e)
    } finally { if (generation === recipientGeneration) recipientBusy.value = false }
  }, 250)
})
// People and links get separate role choices (#519). With one shared picker, adding someone as
// Collaborator left it on Collaborator, and the next link silently handed terminal input to anyone
// holding it. A link is the riskier grant, so its role starts at Viewer on every open and after
// every link created, and only changes when the owner picks it for that link.
const personRole = ref('Viewer'); const linkRole = ref('Viewer'); const expiresAt = ref('')
const createdLinkRole = ref('')
const policyLoaded = ref(false)
const checkedServers = ref([])
const additionalServers = ref(''); const blockedTools = ref(''); const oneTimeUrl = ref(''); const error = ref('')
const linkDrafts = ref({})
// 'load' — the overview itself answered 402, so there is nothing to edit and the gate replaces
// the form. 'save' — the overview loaded but a change was refused (the license lapsed in the
// meantime): the gate appears above the form, which keeps the entries the owner can still see.
const licenseLock = ref(null)
const people = computed(() => data.value.users || data.value.directShares || [])
const groupShares = computed(() => data.value.groups || [])
let loadGeneration = 0
const links = computed(() => data.value.links || [])
const projectShares = computed(() => data.value.projectShares || [])
const supportsToolRestrictions = computed(() => !['cursor', 'openclaw'].includes(String(props.session.agent).toLowerCase()))
function list(value) { return value.split(/[\n,]/).map(item => item.trim()).filter(Boolean) }
// A refresh can follow an unrelated share edit. Only replay choices changed in this window.
function replay(previous, draft, current) {
  const before = new Set(previous || [])
  const selected = new Set(draft)
  const result = new Set(current || [])
  for (const name of before) if (!selected.has(name)) result.delete(name)
  for (const name of selected) if (!before.has(name)) result.add(name)
  return [...result]
}
function mergedPolicy(current) {
  const before = data.value.mcpPolicy
  return {
    blockedServers: replay(before?.blockedServers, checkedServers.value, current?.blockedServers),
    blockedTools: replay(before?.blockedTools, list(blockedTools.value), current?.blockedTools)
  }
}
function applyPolicy(policy, saved) {
  const reset = !policyLoaded.value || saved
  const next = reset ? policy : mergedPolicy(policy)
  if (reset) additionalServers.value = ''
  checkedServers.value = [...(next?.blockedServers || [])]
  blockedTools.value = (next?.blockedTools || []).join('\n')
  policyLoaded.value = true
}

async function load(policySaved = false) {
  const generation = ++loadGeneration
  const sessionId = props.session.id
  try {
    const result = await api.listSessionShares(sessionId)
    if (generation !== loadGeneration || sessionId !== props.session.id) return
    applyPolicy(result.mcpPolicy, policySaved)
    data.value = result
    linkDrafts.value = Object.fromEntries((result.links || []).map(link => [link.id, { role: link.role, expiresAt: link.expiresAt ? link.expiresAt.slice(0, 16) : '' }]))
  } catch (e) {
    if (generation !== loadGeneration || sessionId !== props.session.id) return
    if (isLicenseError(e)) licenseLock.value = 'load'
    else error.value = String(e.message || e)
  }
}
// Every change goes through here: a 402 raises the gate, anything else lands in the error line.
// Before, the handlers had no catch at all and a refused change surfaced only in the console.
async function change(action, { policySaved = false } = {}) {
  const epoch = sessionEpoch
  error.value = ''
  try {
    await action()
    if (epoch === sessionEpoch) await load(policySaved)
  } catch (e) {
    if (epoch !== sessionEpoch) return
    if (isLicenseError(e)) licenseLock.value = licenseLock.value || 'save'
    else error.value = String(e.message || e)
  }
}
// A selected suggestion wins over the text: the input then shows the person's name, not the
// username the backend needs. Without a selection the typed text goes as is, so an exact
// username or email still works where the administrator turned suggestions off.
async function addPerson() {
  const target = recipientChoice.value?.value || recipient.value.trim()
  if (!target) return
  // Typed text is always a person; a group is shared only when it was picked from the list, so
  // a username that happens to equal a group name never turns into a group grant.
  const group = recipientChoice.value?.kind === 'group'
  await change(async () => {
    if (group) await api.upsertShareGroup(props.session.id, { group: target, role: personRole.value })
    else await api.createShareUser(props.session.id, { recipient: target, role: personRole.value })
    recipient.value = ''; recipientChoice.value = null
  })
}
async function changeGroup(share, value) {
  if (value === 'Remove') await change(() => api.deleteShareGroup(props.session.id, share.group))
  else await change(() => api.upsertShareGroup(props.session.id, { group: share.group, role: value }))
}
// The previous answer stays on screen until the next one arrives, so the list does not flicker
// empty between keystrokes; a late answer for older text is dropped.
async function loadGroups(query = '') {
  const sessionId = props.session.id
  const generation = ++groupGeneration
  try {
    const groups = await api.listShareGroups(sessionId, query)
    if (generation === groupGeneration && sessionId === props.session.id) matchingGroups.value = Array.isArray(groups) ? groups : []
  } catch { if (generation === groupGeneration && sessionId === props.session.id) matchingGroups.value = [] }
}
async function changePerson(person, value) {
  if (value === 'Remove') { await removePerson(person); return }
  await change(() => api.updateShareUser(props.session.id, person.recipient || person.owner, { role: value }))
}
async function removePerson(person) { await change(() => api.deleteShareUser(props.session.id, person.recipient || person.owner)) }
async function createLink() {
  await change(async () => {
    const result = await api.createShareLink(props.session.id, { role: linkRole.value, expiresAt: expiresAt.value || null })
    const url = result.url || result.oneTimeUrl
    oneTimeUrl.value = url ? new URL(url, location.origin).href : ''
    createdLinkRole.value = result.link?.role || linkRole.value
    linkRole.value = 'Viewer'
  })
}
async function saveLink(link) { const draft = linkDrafts.value[link.id]; await change(() => api.updateShareLink(props.session.id, link.id, { role: draft.role, expiresAt: draft.expiresAt || null })) }
async function removeLink(link) { await change(() => api.deleteShareLink(props.session.id, link.id)) }
let sessionEpoch = 0
const policyButton = ref(null)
const savingPolicy = ref(false)
async function savePolicy() {
  if (savingPolicy.value) return
  const id = props.session.id
  const epoch = sessionEpoch
  savingPolicy.value = true
  try {
    await change(async () => {
      let current
      try { current = (await api.listSessionShares(id)).mcpPolicy }
      catch { throw new Error('Could not read the current MCP policy. Nothing was saved. Try again.') }
      if (epoch !== sessionEpoch || id !== props.session.id) return
      const policy = mergedPolicy(current)
      policy.blockedServers = [...new Set([...policy.blockedServers, ...list(additionalServers.value)])]
      await api.updateMcpPolicy(id, policy)
    }, { policySaved: true })
  } finally {
    if (epoch === sessionEpoch) {
      savingPolicy.value = false
      await nextTick()
      if (epoch === sessionEpoch) policyButton.value?.focus()
    }
  }
}
async function copyLink() { await navigator.clipboard?.writeText(oneTimeUrl.value) }
onMounted(() => { load(); loadGit(); loadGroups() })
function reset() {
  ++sessionEpoch
  savingPolicy.value = false
  data.value = { users: [], links: [], policy: { blockedServers: [], blockedTools: [] } }
  recipient.value = ''
  recipientChoice.value = null
  ++recipientGeneration
  clearTimeout(recipientTimer)
  recipientOptions.value = []
  recipientBusy.value = false
  recipientChecked.value = false
  personRole.value = 'Viewer'
  linkRole.value = 'Viewer'
  createdLinkRole.value = ''
  expiresAt.value = ''
  policyLoaded.value = false
  checkedServers.value = []
  additionalServers.value = ''
  blockedTools.value = ''
  oneTimeUrl.value = ''
  error.value = ''
  licenseLock.value = null
  linkDrafts.value = {}
  gitNote.value = ''
  matchingGroups.value = []
  clearTimeout(groupTimer)
  load()
  loadGit()
  loadGroups()
}
watch(() => props.session.id, reset)
onUnmounted(() => { ++sessionEpoch; ++loadGeneration; ++recipientGeneration; ++groupGeneration; clearTimeout(recipientTimer); clearTimeout(groupTimer) })
</script>
<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')"><div :class="embedded ? 'embed-inner share-inner' : 'modal'">
    <h3 v-if="!embedded" class="form-title">Share session</h3>
    <LicenseGate v-if="licenseLock" class="gate" feature="Sharing sessions with other users" />
    <template v-if="licenseLock !== 'load'">
    <section>
      <div class="add-row recipient">
        <RecipientPicker v-model:query="recipient" v-model:selected="recipientChoice" :options="recipientSuggestions"
          input-label="Recipient username, email or group" list-label="Matching recipients" placeholder="Name, username, exact email, or group…"
          describedby="recipient-help" :open-on-focus="matchingGroups.length > 0" span-row @submit="addPerson" />
        <select v-model="personRole" class="fit" aria-label="Role for this person or group" data-person-role><option>Viewer</option><option>Collaborator</option></select><button @click="addPerson">Add</button>
      </div>
      <p class="note" data-share-secrets-note>Viewers can read the conversation and the live terminal. Collaborators can also type and read every secret in
        <code>~/.secrets</code> and environment variables. The live terminal does not mask values.</p>
      <details>
        <summary>Learn more about sharing</summary>
        <p class="sub" id="recipient-help">Type at least two characters to find a person or group, or enter an exact email.
          Suggestions may be disabled by your administrator. Only the owner can change session settings, open the shell,
          manage projects or share the session.</p>
      </details>
      <p v-if="recipientBusy" class="sub" role="status">Checking recipient…</p>
      <p v-if="recipientChoice?.kind === 'group'" class="sub" role="status" data-recipient-chosen>Selected group {{ recipientChoice.label }}. Everyone in it gets this role, and loses it on leaving the group. Choose a role and press Add.</p>
      <p v-else-if="recipientChoice" class="sub" role="status" data-recipient-chosen>Selected {{ recipientChoice.label }} (Username: {{ recipientChoice.value }}). Choose a role and press Add.
        <span v-if="recipientChoice.foundBy" data-recipient-found-by>{{ foundByText(recipientChoice.foundBy) }}</span></p>
      <p v-else-if="recipientChecked && !recipientOptions.length && !matchingGroups.length" class="sub" role="status">No matching user. Try the exact sign-in username or email; the person must have signed in here before.</p>
      <div v-if="projectShares.length" class="project-shares" data-share-project-shares>
        <p class="sub">Also open to everyone the session's project is shared with. A role here can add to theirs, never take it away; change it in the project's settings.</p>
        <div v-for="share in projectShares" :key="share.subjectType + ':' + share.subject" class="person inherited">
          <span class="avatar">{{ share.subjectType === 'group' ? '#' : initials(share.subject) }}</span>
          <span class="pname">{{ share.subjectType === 'group' ? groupName(share.subject) : share.subject }}<small v-if="share.subjectType === 'group'"> · group · {{ groupSource(share.subject) }}</small></span>
          <span class="via">{{ share.role }} · via project</span>
        </div>
      </div>
      <div v-for="share in groupShares" :key="'group:' + share.group" class="person" :data-share-group="share.group">
        <span class="avatar">#</span>
        <span class="pname">{{ groupName(share.group) }}<small> · group · {{ groupSource(share.group) }}</small></span>
        <select class="fit" :value="share.role" :aria-label="`Role for group ${groupLabel(share.group)}`" :data-share-group-role="share.group" @change="changeGroup(share, $event.target.value)"><option>Viewer</option><option>Collaborator</option><option>Remove</option></select>
      </div>
      <div v-for="person in people" :key="person.recipient || person.owner" class="person">
        <span class="avatar">{{ initials(person.recipient || person.owner) }}</span>
        <span class="pname">{{ person.recipient || person.owner }}</span>
        <select class="fit" :value="person.role" @change="changePerson(person, $event.target.value)"><option>Viewer</option><option>Collaborator</option><option>Remove</option></select>
      </div>
    </section>

    <section class="bordered">
      <div class="link-intro"><div><div class="sect-title">Share by link</div><div class="sub">Anyone with the link — treat it like a secret.</div></div>
        <div class="add-row tight"><label class="link-role-label" for="share-link-role">Link role</label><select id="share-link-role" v-model="linkRole" class="fit" data-new-link-role><option>Viewer</option><option>Collaborator</option></select><input v-model="expiresAt" class="fit exp" type="datetime-local" aria-label="Link expiration" /><button data-create-link @click="createLink">Create {{ linkRole }} link</button></div>
      </div>
      <p class="sub" :class="{ warn: linkRole === 'Collaborator' }" data-new-link-role-note>{{ linkRole === 'Collaborator'
        ? 'Collaborator link: anyone holding it can type into the terminal.'
        : 'Viewer link: anyone holding it can watch, not type.' }}</p>
      <p v-if="oneTimeUrl" class="one-time" data-one-time-link>Copy this one-time <strong :class="['role-badge', createdLinkRole.toLowerCase()]" data-one-time-link-role>{{ createdLinkRole }}</strong> link now; it cannot be shown again.<button class="copy" @click="copyLink">Copy</button><code>{{ oneTimeUrl }}</code></p>
      <div v-for="link in links" :key="link.id" class="person link-edit">
        <span class="pname mono link-head">{{ link.id }} <span :class="['role-badge', String(link.role).toLowerCase()]" :data-link-role-badge="link.id">{{ link.role === 'Collaborator' ? 'Collaborator · can type' : 'Viewer · read only' }}</span></span>
        <select v-model="linkDrafts[link.id].role" class="fit" :aria-label="`Change role of link ${link.id}`" :data-link-role="link.id"><option>Viewer</option><option>Collaborator</option></select>
        <input v-model="linkDrafts[link.id].expiresAt" class="fit exp" :data-link-expiration="link.id" type="datetime-local" />
        <button :data-save-link="link.id" @click="saveLink(link)">Save</button>
        <button class="danger" @click="removeLink(link)">Revoke</button>
      </div>
    </section>

    <section v-if="gitPats.length" class="bordered" data-share-git>
      <div class="sect-title">Git identity</div>
      <p class="sub">What work in this session is pushed with, whoever types. Collaborators never see the token.</p>
      <p v-for="pat in gitInUse" :key="pat.id" class="git-in-use" data-share-git-in-use>
        Pushes as <strong>{{ gitPatName(pat) }}</strong> on <code>{{ pat.host }}</code>
      </p>
      <p v-if="!gitInUse.length" class="git-in-use" data-share-git-none>No stored token is used by this session.</p>
      <div v-for="group in gitHosts" :key="group.host" class="add-row git-row">
        <code class="git-host">{{ group.host }}</code>
        <select v-model="gitDraft[group.host]" class="fit" :data-share-git-host="group.host">
          <option v-for="pat in group.tokens" :key="pat.id" :value="pat.id">{{ gitPatName(pat) }}{{ pat.isDefault ? ' (default)' : '' }}</option>
          <option value="">No token</option>
        </select>
      </div>
      <button data-share-git-apply :disabled="!gitChanged || gitBusy" @click="applyGit">Use for this session</button>
      <p v-if="gitNote" class="sub" data-share-git-note>{{ gitNote }}</p>
    </section>

    <fieldset v-if="policyLoaded" class="bordered policy" :disabled="savingPolicy">
      <div class="sect-title">MCP security</div>
      <p class="sub">Blocks apply to everyone’s turns, including yours. Restart the session and affected child sessions
        after changing blocked servers. Earlier results stay in the transcript.</p>
      <BlockedServers v-model="checkedServers" :session="session" :saved="data.mcpPolicy?.blockedServers || []" />
      <div class="field"><label>Other servers to block (one per line)
        <textarea v-model="additionalServers" data-blocked-servers placeholder="server-name"></textarea></label></div>
      <p class="sub" v-if="!supportsToolRestrictions">Tool-level restrictions are not available for {{ session.agent }}. Use blocked servers and restart the session.</p>
      <p class="sub" v-else>Tool-level changes apply on the next MCP call.</p>
      <div class="field"><label>Blocked exact tool names (one per line)
        <textarea v-model="blockedTools" :disabled="!supportsToolRestrictions" data-blocked-tools placeholder="mcp__server__tool"></textarea></label></div>
      <button ref="policyButton" @click="savePolicy">{{ savingPolicy ? 'Saving…' : 'Save MCP policy' }}</button>
    </fieldset>
    </template>

    <p v-if="error" class="err">{{ error }}</p>
    <div v-if="!embedded" class="row"><button @click="$emit('close')">Close</button></div>
  </div></div>
</template>
<style scoped>
.overlay { position: fixed; inset: 0; z-index: 50; display: flex; justify-content: center; overflow-y: auto; padding: 24px; background: var(--overlay); }
.modal { width: 640px; max-width: 100%; padding: 22px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); }
.share-inner { padding: 14px 20px 20px; }
.form-title { font-size: 18px; margin: 0 0 6px; }
.gate { margin-bottom: 12px; }
.note, .sub { color: var(--muted-2); font-size: 12px; line-height: 1.5; margin: 0 0 10px; }
.sub { margin: 2px 0 0; }
.note code { font-family: var(--mono); font-size: 11px; }
.sect-title { font-weight: 600; font-size: 13px; color: var(--text); }
section { margin-top: 6px; }
.policy { border: 0; margin: 0; padding: 0; min-width: 0; }
.bordered { border-top: 1px solid var(--border); margin-top: 14px; padding-top: 14px; }
.add-row { display: flex; gap: 8px; align-items: center; margin: 8px 0 10px; position: relative; }
.add-row.tight { margin: 0; flex-wrap: wrap; }
.add-row > input { flex: 1; }
.fit { width: auto; }
.exp { min-width: 170px; }
.person { display: flex; gap: 10px; align-items: center; padding: 6px 0; font-size: 13px; }
.avatar { width: 26px; height: 26px; border-radius: 50%; background: var(--avatar); display: inline-flex; align-items: center; justify-content: center; font-size: 10px; color: var(--btn-text); font-weight: 700; flex-shrink: 0; }
.pname { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.pname small, .via { color: var(--faint); font-weight: 400; font-size: 12px; }
.mono { font-family: var(--mono); font-size: 12px; font-weight: 400; }
.link-intro { display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.one-time { border: 1px solid var(--accent); border-radius: 10px; padding: 10px 12px; font-size: 12px; margin: 10px 0 0; }
.one-time .copy { margin-left: 8px; padding: 3px 10px; font-size: 11px; }
.one-time code { display: block; overflow-wrap: anywhere; margin-top: 6px; color: var(--accent); font-family: var(--mono); }
.link-role-label { font-size: 12px; color: var(--muted-2); }
.warn { color: var(--danger); }
.role-badge { display: inline-block; border: 1px solid var(--border-2); border-radius: 999px; padding: 1px 8px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.person.link-edit { flex-wrap: wrap; }
.link-head { flex-basis: 100%; }
.role-badge.collaborator { border-color: var(--danger); color: var(--danger); }
summary { cursor: pointer; font-size: 13px; display: list-item; padding-block: 6px; }
@media (max-width: 760px), (pointer: coarse) {
  summary, button, select { min-height: 44px; }
  .recipient { flex-wrap: wrap; }
  .recipient :deep(.picker) { flex-basis: 100%; }
  .recipient select { flex: 1; }
}
.git-in-use { font-size: 13px; margin: 8px 0 0; }
.git-row { margin: 6px 0; }
.git-host { flex: 1; min-width: 0; overflow-wrap: anywhere; font-family: var(--mono); font-size: 12px; }
.row { display: flex; justify-content: flex-end; margin-top: 16px; }
.err { color: var(--danger); font: 12px var(--mono); }
@media (max-width: 760px) { .person.link-edit { align-items: stretch; flex-direction: column; } .person.link-edit select, .person.link-edit input { width: 100%; } }
</style>
