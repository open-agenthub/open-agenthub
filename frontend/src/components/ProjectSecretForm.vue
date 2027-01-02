<script setup>
import { computed, nextTick, onMounted, ref, useId } from 'vue'
import { api } from '../api.js'
import { DELIVERIES, MAX_SECRET_BYTES, deliveryLabel, secretConflicts, secretValueBytes } from '../lib/secrets.js'
import SecretValueField from './SecretValueField.vue'
import SecretConflictNote from './SecretConflictNote.vue'

const props = defineProps({ project: Object, secrets: Array, selected: Array, reload: Function })
const emit = defineEmits(['stored', 'added', 'cancel'])
const busy = defineModel('busy', { type: Boolean })
const first = ref(null)
const retry = ref(null)
const valueId = useId()
const name = ref('')
const description = ref('')
const delivery = ref('env')
const value = ref('')
const pending = ref(null)
const error = ref('')
const count = ref(null)
const deliveries = DELIVERIES.filter(d => d.value !== 'browser')
const matches = computed(() => props.secrets.filter(s => s.name === name.value.trim()))
// The immediate write must fit the stored selection even if a withdrawal is still unsaved.
const attached = computed(() => props.project.secretIds || [])
const used = computed(() => props.secrets.filter(s => attached.value.includes(s.id) || props.selected.includes(s.id)))
const candidate = computed(() => ({ id: 'new secret', name: name.value.trim(), delivery: delivery.value }))
function conflicts(secret) {
  return [...used.value.filter(s => s.name === secret.name && s.delivery === secret.delivery), secret]
}
function clashes(secret) { return secretConflicts(conflicts(secret)).length > 0 }
const valid = computed(() => name.value.trim() && value.value && secretValueBytes(value.value) <= MAX_SECRET_BYTES && !clashes(candidate.value))

onMounted(async () => {
  first.value.focus()
  try {
    const sessions = await api.listSessions()
    count.value = sessions.filter(s => s.projectId === props.project.id && !s.sharedBy &&
      s.phase === 'Running' && !Array.isArray(s.secretIds)).length
  } catch { /* A missing count must not suggest nobody receives the secret. */ }
})

async function add(existing) {
  if (busy.value || (!existing && !valid.value) || (existing && clashes(existing))) return
  busy.value = true
  error.value = ''
  try {
    if (pending.value) {
      // A lost response can mean the selection is already stored. Repeat only the project sync.
      if (!await props.reload()) throw new Error('Project no longer available.')
      await nextTick()
    } else {
      pending.value = existing || await api.upsertSecret({ name: name.value.trim(), delivery: delivery.value,
        value: value.value, description: description.value.trim() || null })
      value.value = ''
      if (!existing) emit('stored', pending.value)
    }
    const ids = [...new Set([...attached.value, pending.value.id])]
    const updated = await api.updateProject(props.project.id, { secretIds: ids, secretsVersion: props.project.secretsVersion })
    emit('added', updated, pending.value)
  } catch (e) {
    if (pending.value) {
      error.value = 'Saved in Settings → Secrets. Could not confirm project access. ' +
        (e.status === 400 || e.code === 'secret_copies_pending' ? e.message : 'Retry adding it or check the project settings.')
    } else error.value = e.status === 400 ? e.message : 'Could not confirm the save. Check Settings → Secrets before retrying.'
  } finally {
    busy.value = false
    await nextTick()
    ;(retry.value || first.value)?.focus()
  }
}
</script>

<template>
  <form aria-label="Add project secret" @submit.prevent="add(pending)" @keydown.esc.stop="!busy && emit('cancel')">
    <template v-if="!pending">
      <label>Name<input ref="first" v-model="name" autocomplete="off" maxlength="64" required :disabled="busy" /></label>
      <div v-if="matches.length" role="status">
        Already stored under this name:
        <div v-for="s in matches" :key="s.id">
          {{ deliveryLabel(s.delivery) }} · {{ s.description || s.name }} ({{ s.id }})
          <span v-if="attached.includes(s.id)">Already added</span>
          <button v-else type="button" :aria-label="'Add existing secret ' + s.name + ' (' + s.id + ')'" :disabled="busy || clashes(s)" @click="add(s)">Add existing secret</button>
        </div>
      </div>
      <label>Delivered as<select v-model="delivery" :disabled="busy">
        <option v-for="d in deliveries" :key="d.value" :value="d.value">{{ d.label }}</option>
      </select></label>
      <label :for="valueId">Value</label>
      <SecretValueField :id="valueId" v-model="value" :delivery="delivery" :disabled="busy" />
      <label>Description (optional)<input v-model="description" autocomplete="off" :disabled="busy" /></label>
      <SecretConflictNote :secrets="conflicts(candidate)" subject="Every session in this project" />
    </template>
    <strong v-else>{{ pending.name }} ({{ pending.id }})</strong>
    <p>Added immediately, even if you cancel other changes.
      <span v-if="count === null">The number of running sessions following this project is unavailable.</span>
      <span v-else>{{ count }} running {{ count === 1 ? 'session follows' : 'sessions follow' }} this project.</span>
    </p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button ref="retry" class="primary" :disabled="busy || (!pending && !valid)">{{ pending ? 'Retry adding' : 'Save and add' }}</button>
      <button type="button" :disabled="busy" @click="emit('cancel')">Cancel</button>
    </div>
  </form>
</template>

<style scoped>
form { overflow-wrap: anywhere; font-size: 13px; }
label { display: block; margin-block: 10px 6px; }
input, select { margin-top: 6px; }
p { color: var(--muted-2); }
[role=alert] { color: var(--danger); }
.actions { display: flex; gap: 10px; }
@media (hover: none), (pointer: coarse), (max-width: 760px) {
  button, input, select { min-height: 44px; }
}
</style>
