<script setup>
// The model a session starts on (#461). Free text with the account's list as suggestions: the
// list may be unknown, stale or refused, and a person who knows an id must never be blocked by
// it. Nothing here switches the chosen model when a list changes.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { levelNames } from '../lib/thinking-levels.js'
import { api } from '../api.js'
import { capabilityText, catalogQuery, catalogStatus, modelOptions, unlistedNote } from '../lib/model-catalog.js'

const props = defineProps({
  agent: { type: String, required: true },
  authMode: { type: String, required: true },
  credentialId: { type: String, default: '' },
  modelEndpointUrl: { type: String, default: '' },
  modelValue: { type: String, default: '' },
  effort: String,
  fixedModel: Boolean,
  placeholder: { type: String, default: 'default model' },
  // Injected by tests; the app uses the hub API.
  client: { type: Object, default: () => api }
})
const emit = defineEmits(['update:modelValue', 'update:effort'])

const view = ref(null)
const loading = ref(false)
const notice = ref('')
const listId = `model-options-${Math.random().toString(36).slice(2, 10)}`
const query = computed(() => catalogQuery(props))
const models = computed(() => modelOptions(view.value))
const status = computed(() => catalogStatus(view.value))
const unlisted = computed(() => unlistedNote(view.value, props.modelValue))
const chosen = computed(() => models.value.find(model => model.id === String(props.modelValue || '').trim()) || null)
const thinking = computed(() => props.effort !== undefined && ['Claude', 'Codex'].includes(props.agent)
  && props.authMode !== 'CustomEndpoint')
const levels = computed(() => view.value?.catalog?.state === 'ok' && chosen.value?.id !== 'default'
  ? (chosen.value?.capabilities?.reasoningEfforts || []).filter(level =>
    Object.hasOwn(levelNames, level) && (props.agent === 'Codex' || level !== 'ultra')) : [])
const higher = computed(() => levels.value.filter(level => ['xhigh', 'max', 'ultra'].includes(level)))
let timer = null
let generation = 0

async function load() {
  const current = query.value
  const asked = ++generation
  notice.value = ''
  if (!current) { view.value = null; return }
  loading.value = true
  try {
    const answer = await props.client.modelCatalog(current)
    if (asked === generation) view.value = answer
  } catch {
    if (asked === generation) view.value = null
  } finally {
    if (asked === generation) loading.value = false
  }
}

async function refresh() {
  const current = query.value
  if (!current) return
  const asked = ++generation
  loading.value = true
  notice.value = ''
  try {
    const answer = await props.client.refreshModelCatalog(current)
    if (asked === generation) view.value = answer
  } catch (error) {
    if (asked !== generation) return
    notice.value = error?.status === 409
      ? 'No running session uses this account, so nothing could ask its CLI. Start one, or type the model id.'
      : 'The refresh failed; the list below is the last one known.'
  } finally {
    if (asked === generation) loading.value = false
  }
}

// An endpoint URL is typed character by character; one request per pause, not per key.
watch(() => JSON.stringify(query.value), () => {
  clearTimeout(timer)
  view.value = null
  if (props.authMode === 'CustomEndpoint') timer = setTimeout(load, 400)
  else load()
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="model-picker" data-model-picker>
    <span v-if="fixedModel">Model · {{ modelValue }}</span>
    <template v-else>
    <div class="row">
      <input data-model-input class="mono" :value="modelValue" :list="listId" aria-label="Model"
        :placeholder="placeholder" autocomplete="off" spellcheck="false"
        @input="emit('update:modelValue', $event.target.value)" />
      <button type="button" class="ghost" data-model-refresh :disabled="!query || loading" @click="refresh">
        {{ loading ? 'Reading…' : 'Refresh' }}</button>
    </div>
    <datalist :id="listId">
      <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label || model.id }}{{ model.isDefault ? ' (default)' : '' }}</option>
    </datalist>
    <ul v-if="models.length" class="options" data-model-options aria-label="Models this account offers">
      <li v-for="model in models" :key="model.id">
        <button type="button" class="option" :class="{ on: chosen?.id === model.id }" :aria-pressed="chosen?.id === model.id"
          :data-model-option="model.id" :title="model.description || ''" @click="emit('update:modelValue', model.id)">
          <span class="mono">{{ model.id }}</span><span v-if="model.isDefault" class="tag">default</span>
          <span v-if="capabilityText(model)" class="caps">{{ capabilityText(model) }}</span>
        </button>
      </li>
    </ul>
    </template>
    <template v-if="thinking">
      <small v-if="!modelValue.trim() || modelValue === 'default'">Choose a named model to save a thinking level with it.</small>
      <template v-else-if="levels.length || effort">
        <label>Thinking effort
          <select :value="effort" data-start-effort @change="emit('update:effort', $event.target.value)">
            <option value="">CLI default</option>
            <option v-if="effort && !levels.includes(effort)" :value="effort" disabled>{{ levelNames[effort] }} (not listed)</option>
            <option v-for="level in levels.filter(l => !higher.includes(l))" :key="level" :value="level">{{ levelNames[level] }}</option>
            <optgroup v-if="higher.length" label="Uses much more of your allowance">
              <option v-for="level in higher" :key="level" :value="level">{{ levelNames[level] }}</option>
            </optgroup>
          </select>
        </label>
        <small>Higher levels take longer and use more of your allowance.</small>
      </template>
    </template>
    <small class="status" :class="status.tone" data-model-status aria-live="polite">{{ status.text }}</small>
    <small v-if="unlisted" class="status warn" data-model-unlisted>{{ unlisted }}</small>
    <small v-if="notice" class="status warn" data-model-notice>{{ notice }}</small>
  </div>
</template>

<style scoped>
label { display: block; margin-top: var(--space-2, 6px); }
.row { display: flex; gap: 6px; }
.row input { flex: 1 1 auto; min-width: 0; }
.ghost { flex: 0 0 auto; padding: 6px 10px; border: 1px solid var(--border-2); border-radius: 8px; background: none; color: var(--muted-3); font-size: 12px; }
.ghost:disabled { opacity: .5; }
.options { display: flex; flex-wrap: wrap; gap: 4px; max-height: 132px; overflow-y: auto; margin: 6px 0 0; padding: 0; list-style: none; }
.option { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 6px; max-width: 100%; padding: 4px 8px; border: 1px solid var(--border-2); border-radius: 8px; background: var(--panel); color: var(--text); font-size: 12px; text-align: left; }
/* In a list 44 px high (touch) the text would otherwise hang at the top edge. */
.option { align-content: center; }
.option.on { border-color: var(--strong); }
.option .mono { overflow-wrap: anywhere; }
.tag { color: var(--ok); font-size: 11px; }
.caps { color: var(--muted-3); font-size: 11px; }
small { display: block; margin-top: 5px; font-size: 11px; color: var(--muted-3); }
.status.ok { color: var(--muted-3); }
.status.warn { color: var(--warn); }
</style>
