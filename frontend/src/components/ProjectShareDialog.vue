<script setup>
// Who can open the sessions of a project (#409). A share here reaches every session in the
// project, the ones started later included, and their child sessions; a share on a single session
// can only add to it. docs/session-sharing.md records the precedence.
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from '../api.js'
import { initials } from '../lib/text.js'
import { isLicenseError } from '../lib/license.js'
import LicenseGate from './LicenseGate.vue'
import RecipientPicker from './RecipientPicker.vue'
import { foundByText } from '../lib/recipients.js'
import { groupLabel, groupName, groupSource } from '../lib/groups.js'

const props = defineProps({ project: { type: Object, required: true } })
defineEmits(['close'])

const shares = ref([])
const loaded = ref(false)
const locked = ref(false)
const error = ref('')
const kind = ref('user')
const subject = ref('')
const role = ref('Viewer')
const users = ref([])
const groups = ref([])
const searched = ref(false)
const chosen = ref(null)
const suggestions = computed(() => kind.value === 'user'
  ? users.value.map(person => ({ value: person.username, label: person.displayName || person.username, detail: `Username: ${person.username}`, foundBy: person.foundBy }))
  : groups.value.map(group => ({ value: group, label: groupLabel(group) })))
// A selection belongs to the kind it was made under; a user picked and then switched to Group
// would otherwise be sent as a group name.
watch(kind, () => { chosen.value = null })
let generation = 0
let timer

const people = computed(() => shares.value.filter(share => share.subjectType === 'user'))
const teams = computed(() => shares.value.filter(share => share.subjectType === 'group'))

async function load() {
  try { shares.value = (await api.listProjectShares(props.project.id)) || [] }
  catch (e) {
    if (isLicenseError(e)) locked.value = true
    else error.value = String(e.message || e)
  } finally { loaded.value = true }
}

// The owner's own groups are the only ones a project can go to, so they are offered up front;
// users are looked up as they are typed, with the same rules as the session dialog.
async function search(query) {
  const current = ++generation
  try {
    const found = await api.findProjectShareRecipients(props.project.id, query)
    if (current !== generation) return
    users.value = found?.users || []
    groups.value = found?.groups || []
    searched.value = !!query
  } catch (e) {
    if (current === generation && !isLicenseError(e)) error.value = String(e.message || e)
  }
}
watch(subject, value => {
  clearTimeout(timer)
  searched.value = false
  timer = setTimeout(() => search(value.trim()), 250)
})

async function change(action) {
  error.value = ''
  try { await action(); await load() }
  catch (e) {
    if (isLicenseError(e)) locked.value = true
    else error.value = String(e.message || e)
  }
}
async function add() {
  const name = chosen.value?.value || subject.value.trim()
  if (!name) return
  await change(async () => {
    await api.upsertProjectShare(props.project.id, { subjectType: kind.value, subject: name, role: role.value })
    subject.value = ''; chosen.value = null
  })
}
async function setRole(share, value) {
  if (value === 'Remove') await change(() => api.deleteProjectShare(props.project.id, share.subjectType, share.subject))
  else await change(() => api.upsertProjectShare(props.project.id, { subjectType: share.subjectType, subject: share.subject, role: value }))
}

onMounted(async () => { await load(); if (!locked.value) search('') })
onUnmounted(() => { ++generation; clearTimeout(timer) })
</script>

<template>
  <div class="overlay" data-project-share @click.self="$emit('close')">
    <div class="modal">
      <h3>Share “{{ project.name }}”</h3>
      <LicenseGate v-if="locked" feature="Sharing projects with other users" />
      <template v-else>
        <p class="note">Everyone listed here opens every session in this project with the role shown —
          sessions started later and their child sessions included. A share on a single session can give
          someone more, never less. Removing a person here closes the project's sessions to them at once.</p>
        <p class="note">Anyone with terminal input can read whatever a session holds, including its secrets.</p>

        <div class="add-row">
          <select v-model="kind" class="fit" aria-label="Share with" data-project-share-kind><option value="user">User</option><option value="group">Group</option></select>
          <RecipientPicker v-model:query="subject" v-model:selected="chosen" :options="suggestions"
            :input-label="kind === 'user' ? 'Username or email' : 'Group name'"
            :list-label="kind === 'user' ? 'Matching users' : 'Your groups'" :open-on-focus="kind === 'group'"
            :placeholder="kind === 'user' ? 'Name, username, or exact email…' : 'One of your groups…'"
            data-project-share-subject @submit="add" />
          <select v-model="role" class="fit" data-project-share-role><option>Viewer</option><option>Collaborator</option></select>
          <button data-project-share-add @click="add">Add</button>
        </div>
        <p v-if="chosen" class="sub" role="status" data-recipient-chosen>Selected {{ chosen.label }}{{ kind === 'user' ? ` (Username: ${chosen.value})` : ' (group)' }}. Choose a role and press Add.
          <span v-if="chosen.foundBy" data-recipient-found-by>{{ foundByText(chosen.foundBy) }}</span></p>
        <p v-else-if="kind === 'user' && searched && !users.length" class="sub" role="status">No matching user. The person must have signed in here before.</p>
        <p v-else-if="kind === 'group' && loaded && !groups.length" class="sub" role="status">You can share with the groups you belong to; none match.</p>

        <section class="bordered">
          <div class="sect-title">Who has access</div>
          <p v-if="loaded && !shares.length" class="sub" data-project-share-empty>Only you.</p>
          <div v-for="share in [...teams, ...people]" :key="share.subjectType + ':' + share.subject" class="person"
            :data-project-share-entry="share.subjectType + ':' + share.subject">
            <span class="avatar">{{ share.subjectType === 'group' ? '#' : initials(share.subject) }}</span>
            <span class="pname">{{ share.subjectType === 'group' ? groupName(share.subject) : share.subject }}<small v-if="share.subjectType === 'group'"> · group · {{ groupSource(share.subject) }}</small></span>
            <select class="fit" :value="share.role" :data-project-share-entry-role="share.subjectType + ':' + share.subject" @change="setRole(share, $event.target.value)"><option>Viewer</option><option>Collaborator</option><option>Remove</option></select>
          </div>
        </section>
      </template>
      <p v-if="error" class="err" role="alert" data-project-share-error>{{ error }}</p>
      <div class="row"><button @click="$emit('close')">Close</button></div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center; overflow-y: auto; padding: 24px; background: var(--overlay); }
.modal { width: 560px; max-width: 100%; padding: 22px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); }
h3 { margin: 0 0 6px; font-size: 18px; }
.note, .sub { margin: 0 0 10px; color: var(--muted-2); font-size: 12px; line-height: 1.5; }
.sect-title { font-weight: 600; font-size: 13px; color: var(--text); margin-bottom: 4px; }
section.bordered { border-top: 1px solid var(--border); margin-top: 14px; padding-top: 14px; }
.add-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0 10px; }
.fit { width: auto; }
.person { display: flex; gap: 10px; align-items: center; padding: 6px 0; font-size: 13px; }
.avatar { width: 26px; height: 26px; border-radius: 50%; background: var(--avatar); display: inline-flex; align-items: center; justify-content: center; font-size: 10px; color: var(--btn-text); font-weight: 700; flex-shrink: 0; }
.pname { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.pname small { color: var(--faint); font-weight: 400; }
.err { color: var(--danger); font: 12px var(--mono); }
.row { display: flex; justify-content: flex-end; margin-top: 16px; }
</style>
