<script setup>
import { computed, nextTick, ref, useId, watch } from 'vue'
import { api } from '../api.js'
import { DELIVERIES, MAX_SECRET_BYTES, parseSites, secretValueBytes } from '../lib/secrets.js'
import BrowserSiteFields from './BrowserSiteFields.vue'
import SecretValueField from './SecretValueField.vue'

const props = defineProps({ project: Object, chosen: Array, disabled: Boolean })
const emit = defineEmits(['created'])
const open = defineModel('open', { type: Boolean, default: false })
const name = ref('')
const delivery = ref('env')
const value = ref('')
const sites = ref('')
const anyField = ref(false)
const projectScope = ref(false)
const saving = ref(false)
const error = ref('')
const trigger = ref(null)
const first = ref(null)
const duplicate = computed(() => props.chosen.some(s => s.name === name.value.trim() && s.delivery === delivery.value))

watch(() => props.project?.id, () => { projectScope.value = false })
// Closed from outside as well: a page that stays alive in the background must not keep the value.
watch(open, shown => { if (!shown) value.value = '' })

function toggle(show) {
  open.value = show
  name.value = value.value = sites.value = error.value = ''
  anyField.value = false
  delivery.value = 'env'
  projectScope.value = false
  nextTick(() => (show ? first : trigger).value?.focus())
}

const valueId = useId()
const siteMissing = computed(() => delivery.value === 'browser' && !parseSites(sites.value).length)
const tooLarge = computed(() => secretValueBytes(value.value) > MAX_SECRET_BYTES)

// Only adds this one secret, so a selection changed in another window meanwhile is no reason to ask: it is read again.
async function addToProject(project, id) {
  const add = current => api.updateProject(current.id, { secretIds: [...(current.secretIds || []), id], secretsVersion: current.secretsVersion })
  try { return await add(project) } catch (e) {
    const current = e.code === 'project_changed' && (await api.listProjects()).find(p => p.id === project.id)
    if (!current) throw e
    return add(current)
  }
}

async function save() {
  if (props.disabled || saving.value || duplicate.value || tooLarge.value || siteMissing.value || !name.value.trim() || !value.value) return
  saving.value = true
  error.value = ''
  const project = projectScope.value && props.project
  try {
    const secret = await api.upsertSecret({ name: name.value.trim(), delivery: delivery.value, value: value.value,
      ...(delivery.value === 'browser' && { sites: parseSites(sites.value), anyField: anyField.value }) })
    value.value = ''
    let updated
    if (project) {
      try {
        updated = await addToProject(project, secret.id)
      } catch {
        // The store write already succeeded. Retrying it would create another namesake.
        toggle(false)
        error.value = 'Secret saved for this session. Could not confirm project access. Check Projects before continuing.'
        emit('created', secret)
        return
      }
    }
    emit('created', secret, updated)
    toggle(false)
  } catch (e) {
    error.value = e.status === 400 ? e.message : 'Could not confirm the save. Check Secrets in Settings before retrying.'
  } finally { saving.value = false }
}
</script>

<template>
  <div class="inline-secret">
    <button v-if="!open" ref="trigger" type="button" :disabled="disabled" @click="toggle(true)">+ New secret</button>
    <form v-else aria-label="Add secret" @submit.prevent="save" @keydown.esc.stop="!saving && toggle(false)">
      <div class="fields">
        <label>Name<input ref="first" v-model="name" required maxlength="64" :disabled="saving" autocomplete="off" /></label>
        <label>Delivered as<select v-model="delivery" :disabled="saving">
          <option v-for="d in DELIVERIES" :key="d.value" :value="d.value">{{ d.label }}</option>
        </select></label>
        <label v-if="project?.id">Scope<select v-model="projectScope" :disabled="saving">
          <option :value="false">Personal · This session</option>
          <option :value="true">Project · {{ project.name }}</option>
        </select></label>
        <div class="value" :class="{ wide: delivery === 'file' }">
          <label :for="valueId">Value</label>
          <SecretValueField :id="valueId" v-model="value" :delivery="delivery" :disabled="saving" />
        </div>
        <BrowserSiteFields v-if="delivery === 'browser'" :id="valueId" v-model:sites="sites" v-model:any-field="anyField" class="wide" :disabled="saving" />
      </div>
      <p v-if="duplicate" role="alert">This session already receives that name with the same delivery.</p>
      <p v-else-if="!value" class="hint">Enter a value to save the secret.</p>
      <p v-else-if="siteMissing" class="hint">Enter at least one website to save the secret.</p>
      <p class="hint">Saved immediately in Settings &gt; Secrets, even if you cancel.
        <strong v-if="projectScope">Sessions following this project and their children will receive it.</strong>
        <template v-else>Only this session will receive it by default.</template>
      </p>
      <div class="actions">
        <button class="primary" :disabled="saving || !name.trim() || !value || duplicate || tooLarge || siteMissing">Save secret</button>
        <button type="button" :disabled="saving" @click="toggle(false)">Cancel</button>
      </div>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.inline-secret { margin-block: 14px; }
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.actions { display: flex; gap: 10px; }
input, select { margin-top: 6px; }
.value label { margin: 0; }
.value > :deep(input), .value > :deep(.secret-value) { margin-top: 6px; }
/* A file value is several lines wide and tall; half a row would wrap every PEM line. */
.value.wide, .fields > .wide { grid-column: 1 / -1; }
.hint { color: var(--muted-2); font-size: 13px; }
[role=alert] { color: var(--danger); }
@media (max-width: 760px) {
  .fields { grid-template-columns: minmax(0, 1fr); }
  button, input, select { min-height: 44px; }
}
</style>
