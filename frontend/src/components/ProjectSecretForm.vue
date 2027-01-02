<script setup>
import { computed, nextTick, onMounted, ref, useId } from 'vue'
import { api } from '../api.js'
import { DELIVERIES, MAX_SECRET_BYTES, deliveryLabel, secretConflicts, secretPlace, secretValueBytes } from '../lib/secrets.js'
import SecretValueField from './SecretValueField.vue'
import SecretConflictNote from './SecretConflictNote.vue'

const props = defineProps({ project: Object, secrets: Array, selected: Array, reload: Function })
const emit = defineEmits(['library', 'stored', 'added', 'cancel'])
const busy = defineModel('busy', { type: Boolean })
const first = ref(null)
const retry = ref(null)
const valueId = useId()
const name = ref('')
const description = ref('')
const delivery = ref('env')
const value = ref('')
const pending = ref(null)
const uncertain = ref(false)
const choices = ref(null)
const review = ref(null)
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

// A failed response can follow a committed creation. Keep the original library until a read succeeds.
async function checkCreation() {
  uncertain.value = true
  try {
    const known = new Set(props.secrets.map(s => s.id))
    const library = await api.listSecrets()
    const found = library.filter(s => !known.has(s.id) && s.name === name.value.trim() && s.delivery === delivery.value)
    emit('library', library)
    uncertain.value = false
    if (!found.length) {
      error.value = 'It is not in your library. You can save again.'
      return
    }
    value.value = ''
    if (found.length === 1) {
      pending.value = found[0]
      error.value = 'Found a new secret in Settings. Retry adding it to this project.'
    } else {
      choices.value = found
      error.value = 'Several new secrets match. Choose which one to add.'
    }
  } catch {
    error.value = 'Could not check whether the secret was saved. Check again before continuing.'
  }
}

async function add(existing) {
  if (busy.value || (choices.value && !existing) || (!uncertain.value && !existing && !valid.value)) return
  busy.value = true
  error.value = ''
  try {
    if (uncertain.value) return await checkCreation()
    if (existing) {
      pending.value = existing
      choices.value = null
      value.value = ''
      if (!await props.reload()) throw new Error('Project no longer available.')
      await nextTick()
      const current = props.secrets.find(s => s.id === existing.id)
      if (!current || current.name !== existing.name || current.delivery !== existing.delivery) {
        pending.value = null
        choices.value = current ? [current] : []
        error.value = current ? 'This secret changed. Review its new destination before adding it.' : 'This secret no longer exists.'
        return
      }
      pending.value = current
    } else {
      try {
        pending.value = await api.upsertSecret({ name: name.value.trim(), delivery: delivery.value,
          value: value.value, description: description.value.trim() || null })
      } catch (e) {
        if (e.status === 400) error.value = e.message
        else await checkCreation()
        return
      }
      value.value = ''
      emit('stored', pending.value)
    }
    if (clashes(pending.value)) return
    const ids = [...new Set([...attached.value, pending.value.id])]
    const updated = await api.updateProject(props.project.id, { secretIds: ids, secretsVersion: props.project.secretsVersion })
    emit('added', updated, pending.value)
  } catch (e) {
    error.value = 'Saved in Settings → Secrets. Could not confirm project access. ' +
      (e.status === 400 || e.code === 'secret_copies_pending' ? e.message : 'Retry adding it or check the project settings.')
  } finally {
    busy.value = false
    await nextTick()
    ;(review.value || retry.value || first.value)?.focus()
  }
}
</script>

<template>
  <form aria-label="Add project secret" @submit.prevent="add(pending)" @keydown.esc.stop="!busy && emit('cancel')">
    <div v-if="choices" ref="review" tabindex="-1">
      <div v-for="s in choices" :key="s.id">
        <p>{{ deliveryLabel(s.delivery) }} · {{ secretPlace(s) }} · {{ s.description }} ({{ s.id }})</p>
        <button type="button" :disabled="busy" @click="add(s)">Add {{ s.name }} ({{ s.id }})</button>
      </div>
    </div>
    <template v-else-if="!pending && !uncertain">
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
    <template v-else-if="pending">
      <strong>{{ secretPlace(pending) }} ({{ pending.id }})</strong>
      <SecretConflictNote :secrets="conflicts(pending)" subject="Every session in this project" />
    </template>
    <p>Save and add applies only this secret now. Other changes wait for Save.
      <span v-if="count === null">The number of running sessions following this project is unavailable.</span>
      <span v-else>{{ count }} running {{ count === 1 ? 'session follows' : 'sessions follow' }} this project.</span>
    </p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button v-if="!choices" ref="retry" class="primary" :disabled="busy || (!uncertain && !pending && !valid)">{{ uncertain ? 'Check again' : pending ? 'Retry adding' : 'Save and add' }}</button>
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
