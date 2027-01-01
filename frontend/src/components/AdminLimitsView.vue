<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api } from '../api.js'
import { errorText } from '../lib/errors.js'
import { agentOptions } from '../lib/agent.js'
import { isLicenseError } from '../lib/license.js'
import { formatCost } from '../lib/usage.js'
import LicenseGate from './LicenseGate.vue'
import RecipientPicker from './RecipientPicker.vue'
import { groupLabel, groupName, groupSource, isAgentHubGroup } from '../lib/groups.js'

defineProps({ embedded: { type: Boolean, default: false } })

const limits = ref([])
const groups = ref([])
const loading = ref(true)
const error = ref('')
const needsLicense = ref(false)
const allowedChecked = reactive(Object.fromEntries(agentOptions.map(o => [o.value, false])))

async function load() {
  loading.value = true; error.value = ''; needsLicense.value = false
  try {
    const [limitRows, groupRows, allowed] = await Promise.all([
      api.eeListLimits(), api.eeListGroups(), api.adminGetAllowedAgents()
    ])
    limits.value = limitRows
    groups.value = groupRows
    const listed = new Set(allowed?.agents || [])
    for (const option of agentOptions) allowedChecked[option.value] = listed.has(option.value)
  } catch (e) {
    fail(e)
  } finally { loading.value = false }
}
onMounted(load)

// Limits, group roles and the agent allowlist are all enterprise endpoints: a 402 from any of
// them — on load or on a later save, once the license lapsed — swaps the pane for the gate.
function fail(e) {
  if (isLicenseError(e)) needsLicense.value = true
  else error.value = errorText(e)
}

const globalLimit = computed(() => limits.value.find(l => l.scope === 'global'))
const groupLimits = computed(() => limits.value.filter(l => l.scope === 'group'))
const userLimits = computed(() => limits.value.filter(l => l.scope === 'user'))

// ---- edit state ----
const globalInput = ref('')
const newScope = ref('user')
const newTarget = ref('')
const newAmount = ref('')
const busy = ref(false)

function parseAmount(raw) {
  const n = Number(String(raw).trim())
  return Number.isFinite(n) && n >= 0 ? n : null
}

async function run(action) {
  busy.value = true; error.value = ''
  try { limits.value = await action() ?? limits.value }
  catch (e) { fail(e) }
  finally { busy.value = false }
}

async function saveGlobal() {
  const amount = parseAmount(globalInput.value)
  if (amount === null) { error.value = 'Enter a non-negative amount.'; return }
  await run(() => api.eeSetLimit({ scope: 'global', limitUsd: amount }))
  globalInput.value = ''
}

async function addLimit() {
  const amount = parseAmount(newAmount.value)
  if (amount === null) { error.value = 'Enter a non-negative amount.'; return }
  if (!newTarget.value.trim()) { error.value = 'Enter a user or group name.'; return }
  await run(() => api.eeSetLimit({ scope: newScope.value, target: newTarget.value.trim(), limitUsd: amount }))
  newTarget.value = ''; newAmount.value = ''
}

async function removeLimit(l) {
  await run(async () => { await api.eeDeleteLimit(l.scope, l.target); return limits.value.filter(x => !(x.scope === l.scope && x.target === l.target)) })
}

const newGroup = ref('')
const newGroupRole = ref('admin')

// Free entry: a group nobody has signed in with yet still gets a mapping, so the first
// member of e.g. a new admin group is an admin on their very first request.
async function addGroupRole() {
  const name = newGroup.value.trim()
  if (!name) { error.value = 'Enter a group name.'; return }
  await setRole(name, newGroupRole.value)
  if (!error.value) newGroup.value = ''
}

async function setRole(group, role) {
  busy.value = true; error.value = ''
  try { groups.value = await api.eeSetGroupRole(group, role || null) }
  catch (e) {
    fail(e)
    // A refused change (409: it would leave no admin) must not stay visible in the select.
    try { groups.value = await api.eeListGroups() } catch { /* the error above already shows */ }
  }
  finally { busy.value = false }
}

// ---- groups created here (#602) ----
const newManaged = ref('')
const openGroup = ref('')
const members = ref(null)
const newMember = ref('')
const memberChoice = ref(null)
const candidates = ref([])

async function createGroup() {
  const name = newManaged.value.trim()
  if (!name) { error.value = 'Enter a group name.'; return }
  busy.value = true; error.value = ''
  try {
    groups.value = await api.eeCreateGroup(name)
    newManaged.value = ''
    await toggleMembers(`agenthub:${name.replace(/^\//, '')}`, true)
  } catch (e) { fail(e) }
  finally { busy.value = false }
}

async function deleteGroup(g) {
  busy.value = true; error.value = ''
  try {
    await api.eeDeleteGroup(g.name)
    if (openGroup.value === g.name) { openGroup.value = ''; members.value = null }
    groups.value = await api.eeListGroups()
    limits.value = await api.eeListLimits()
  } catch (e) { fail(e) }
  finally { busy.value = false }
}

async function toggleMembers(key, open = openGroup.value !== key) {
  if (!open) { openGroup.value = ''; members.value = null; return }
  openGroup.value = key; members.value = null; newMember.value = ''; memberChoice.value = null; candidates.value = []
  try { members.value = await api.eeGroupMembers(key) } catch (e) { fail(e) }
  if (members.value?.managed) findCandidates()
}

// Type-ahead over signed-in users (#753), by name, username or email. Existing members come back
// marked and are listed but not pickable, so the admin sees why a name does not take. Each answer
// carries its sequence number: a slow reply for "al" must not replace the list for "alice".
let candidateSeq = 0
let candidateTimer = null
async function findCandidates() {
  clearTimeout(candidateTimer)
  const seq = ++candidateSeq
  const key = openGroup.value
  try {
    const rows = await api.eeGroupMemberCandidates(key, newMember.value.trim())
    if (seq === candidateSeq && key === openGroup.value) candidates.value = Array.isArray(rows) ? rows : []
  } catch { /* the picker keeps free entry; Add reports what went wrong */ }
}
watch(newMember, () => { clearTimeout(candidateTimer); candidateTimer = setTimeout(findCandidates, 200) })
onBeforeUnmount(() => clearTimeout(candidateTimer))
const candidateOptions = computed(() => candidates.value.map(c => ({
  value: c.owner,
  label: c.displayName || c.owner,
  detail: [c.displayName && c.displayName !== c.owner ? c.owner : '', c.email, c.member ? 'already a member' : '']
    .filter(Boolean).join(' · '),
  disabled: c.member
})))

async function memberChange(action) {
  busy.value = true; error.value = ''
  try {
    members.value = await action()
    groups.value = await api.eeListGroups()
  } catch (e) {
    fail(e)
    try { members.value = await api.eeGroupMembers(openGroup.value) } catch { /* the error above already shows */ }
  }
  finally { busy.value = false }
}

async function addMember() {
  // A pick names the user exactly; typed text without one is still taken as a username.
  const owner = memberChoice.value?.value || newMember.value.trim()
  if (!owner) { error.value = 'Enter a name, username or email and pick a user.'; return }
  await memberChange(() => api.eeAddGroupMember(openGroup.value, owner))
  if (!error.value) { newMember.value = ''; memberChoice.value = null; findCandidates() }
}

async function removeMember(owner) {
  await memberChange(() => api.eeRemoveGroupMember(openGroup.value, owner))
  findCandidates()
}

function limitTarget(l) {
  return l.scope === 'group' ? groupLabel(l.target) : l.target
}

async function saveAllowedAgents() {
  busy.value = true; error.value = ''
  try {
    const agents = agentOptions.filter(o => allowedChecked[o.value]).map(o => o.value)
    const result = await api.adminSetAllowedAgents(agents)
    const listed = new Set(result?.agents || [])
    for (const option of agentOptions) allowedChecked[option.value] = listed.has(option.value)
  } catch (e) {
    fail(e)
  } finally { busy.value = false }
}
</script>
<template>
  <div class="pane" :class="{ embed: embedded }">
    <h3>Usage limits &amp; groups</h3>
    <p class="lead">Monthly API budgets for everyone, a group, or a single user — the strictest limit wins, and personal limits still apply. Groups come from your identity provider or are created here; map them to roles here.</p>
    <p v-if="error" class="err">{{ error }}</p>
    <p v-if="loading" class="muted">Loading…</p>
    <LicenseGate v-else-if="needsLicense" data-limits-locked feature="Usage limits, group roles and the agent allowlist" />
    <template v-else>
      <div class="card block" data-global-limit>
        <div class="block-head">Global limit</div>
        <div class="rowline">
          <span class="grow">{{ globalLimit ? `${formatCost(globalLimit.limitUsd)} per user and month` : 'No global limit — API usage is unlimited by default.' }}</span>
          <input v-model="globalInput" :placeholder="globalLimit ? String(globalLimit.limitUsd) : 'USD/month'" inputmode="decimal" />
          <button class="sm" :disabled="busy" data-save-global @click="saveGlobal">Set</button>
          <button v-if="globalLimit" class="sm ghost danger-text" :disabled="busy" @click="removeLimit(globalLimit)">Remove</button>
        </div>
      </div>

      <div class="card block" data-scoped-limits>
        <div class="block-head">Per-user and per-group limits</div>
        <div v-for="l in [...userLimits, ...groupLimits]" :key="l.scope + ':' + l.target" class="rowline bordered">
          <span class="pill" :class="l.scope">{{ l.scope }}</span>
          <span class="grow mono">{{ limitTarget(l) }}</span>
          <span class="mono">{{ formatCost(l.limitUsd) }}/mo</span>
          <button class="sm ghost danger-text" :disabled="busy" @click="removeLimit(l)">Remove</button>
        </div>
        <p v-if="!userLimits.length && !groupLimits.length" class="muted">No user or group limits yet.</p>
        <div class="rowline add">
          <select v-model="newScope"><option value="user">user</option><option value="group">group</option></select>
          <input v-model="newTarget" class="grow" :placeholder="newScope === 'user' ? 'username' : 'group'" :list="newScope === 'group' ? 'known-groups' : undefined" data-limit-target />
          <datalist id="known-groups"><option v-for="g in groups" :key="g.name" :value="g.name">{{ groupLabel(g.name) }}</option></datalist>
          <input v-model="newAmount" placeholder="USD/month" inputmode="decimal" data-limit-amount />
          <button class="sm" :disabled="busy" data-add-limit @click="addLimit">Add</button>
        </div>
      </div>

      <div class="card block" data-group-roles>
        <div class="block-head">Groups &amp; roles</div>
        <p class="muted intro">Groups come from two places: the <b>identity provider</b> (read from the token or userinfo, see <code>ee.groups</code> in the Helm values) and <b>AgentHub</b> groups created here. They are separate even when the names match — a share or role names exactly one of them. Members of an <b>admin</b> group get access to this admin area; a <b>user</b> group only labels its members and does not restrict sign-in. Admin wins when someone is in both, and a role set for a user under <i>Users &amp; seats</i> wins over every group.</p>
        <template v-for="g in groups" :key="g.name">
          <div class="rowline bordered" :data-group-row="g.name">
            <span class="grow mono">{{ groupName(g.name) }}</span>
            <span class="pill" :class="isAgentHubGroup(g.name) ? 'agenthub' : 'idp'" data-group-source>{{ groupSource(g.name) }}</span>
            <button class="sm ghost members" :disabled="busy" :data-group-members-toggle="g.name" @click="toggleMembers(g.name)">{{ g.memberCount }} member{{ g.memberCount === 1 ? '' : 's' }}</button>
            <select :value="g.role || ''" :disabled="busy" @change="setRole(g.name, $event.target.value)">
              <option value="">no role</option>
              <option value="user">user</option>
              <option value="admin">admin</option>
            </select>
            <button v-if="isAgentHubGroup(g.name)" class="sm ghost danger-text" :disabled="busy" :data-delete-group="g.name" @click="deleteGroup(g)">Delete</button>
          </div>
          <div v-if="openGroup === g.name" class="members-panel" :data-group-members="g.name">
            <p v-if="!members" class="muted">Loading…</p>
            <template v-else-if="members.managed">
              <div v-for="m in members.members" :key="m.owner" class="rowline" :data-group-member="m.owner">
                <span class="grow">{{ m.displayName || m.owner }} <small class="mono muted">{{ m.owner }}</small></span>
                <button class="sm ghost danger-text" :disabled="busy" :data-remove-member="m.owner" @click="removeMember(m.owner)">Remove</button>
              </div>
              <p v-if="!members.members.length" class="muted">No members yet.</p>
              <div class="rowline picker-row">
                <RecipientPicker v-model:query="newMember" v-model:selected="memberChoice" :options="candidateOptions"
                  input-label="User to add" list-label="Users who have signed in" placeholder="Name, username or email…"
                  open-on-focus span-row data-new-member @submit="addMember" />
                <button class="sm" :disabled="busy" data-add-member @click="addMember">Add member</button>
              </div>
              <p class="muted small">Deleting the group also removes its role, limit and every share made with it.</p>
            </template>
            <template v-else>
              <div v-for="owner in members.idpMembers" :key="owner" class="rowline" :data-group-member="owner"><span class="mono">{{ owner }}</span></div>
              <p v-if="!members.idpMembers.length" class="muted">Nobody signed in with this group yet.</p>
              <p class="muted small">Members come from the identity provider, as of each member's last sign-in. Change them there.</p>
            </template>
          </div>
        </template>
        <p v-if="!groups.length" class="muted">No groups yet — identity-provider groups appear after users sign in with them; AgentHub groups are created below.</p>
        <div class="rowline add">
          <input v-model="newManaged" class="grow" placeholder="new AgentHub group" data-new-managed-group @keydown.enter="createGroup" />
          <button class="sm" :disabled="busy" data-create-group @click="createGroup">Create group</button>
        </div>
        <div class="rowline">
          <input v-model="newGroup" class="grow" placeholder="identity-provider group (as the IdP sends it)" data-new-group />
          <select v-model="newGroupRole"><option value="admin">admin</option><option value="user">user</option></select>
          <button class="sm" :disabled="busy" data-add-group-role @click="addGroupRole">Map</button>
        </div>
      </div>

      <div class="card block" data-allowed-agents>
        <div class="block-head">Allowed agents</div>
        <p class="muted intro">Optionally restrict which agent kinds may be used for new sessions. Leave every box unchecked for no restriction (all agents allowed).</p>
        <div class="rowline agents">
          <label v-for="option in agentOptions" :key="option.value" class="agent-check" :data-allowed-agent="option.value">
            <input type="checkbox" v-model="allowedChecked[option.value]" :disabled="busy" />
            <span>{{ option.label }}</span>
          </label>
        </div>
        <div class="rowline">
          <button class="sm" :disabled="busy" data-save-allowed-agents @click="saveAllowedAgents">Save agents</button>
        </div>
      </div>
    </template>
  </div>
</template>
<style scoped>
.pane { max-width: 640px; display: flex; flex-direction: column; gap: 14px; }
.pane h3 { font-size: 22px; margin: 0; }
.lead { font-size: 13px; color: var(--muted-2); margin: 0 0 4px; }
.block { padding: 15px 17px; display: flex; flex-direction: column; gap: 10px; }
.block-head { font-weight: 700; font-size: 13px; color: var(--strong); }
.rowline { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.rowline.bordered { border-top: 1px solid var(--border); padding-top: 10px; }
.rowline.add { border-top: 1px solid var(--border); padding-top: 12px; }
.rowline.agents { gap: 14px; }
.grow { flex: 1; min-width: 120px; }
.mono { font-family: var(--mono); font-size: 12px; }
input, select { max-width: 140px; }
input.grow { max-width: none; }
.sm { font-size: 12px; padding: 6px 13px; border-radius: 9px; }
.danger-text { color: var(--danger); }
.pill { font-size: 10px; font-weight: 700; letter-spacing: 0.06em; padding: 1px 8px; border-radius: 8px; }
.pill.user { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.pill.group { color: var(--sched); background: color-mix(in srgb, var(--sched) 12%, transparent); }
.members { font-size: 12px; color: var(--muted-3); }
.pill.agenthub { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.pill.idp { color: var(--muted-2); background: color-mix(in srgb, var(--muted) 12%, transparent); }
.picker-row { position: relative; flex-wrap: nowrap; }
.members-panel { margin: 0 0 4px 12px; padding: 10px 12px; border-left: 2px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.small { font-size: 11px; }
.intro { margin: 0; font-size: 12px; }
.agent-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); cursor: pointer; }
.agent-check input { width: auto; max-width: none; }
.muted { color: var(--muted); font-size: 13px; margin: 0; }
.err { color: var(--danger); font: 12px var(--mono); }
code { font-family: var(--mono); font-size: 12px; }
/* The pane's compact controls are fine for a mouse; a finger needs 44 px (WCAG 2.5.5). */
@media (pointer: coarse) { .sm, input, select { min-height: 44px; } }
</style>
