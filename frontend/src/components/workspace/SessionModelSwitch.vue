<script setup>
import { useProgressWarnings } from '../../lib/progress-warning.js'
import NavIcon from '../NavIcon.vue'
// The model of a running session, next to the composer (#579; in the session bar before that, #478,
// docs/design/live-model-switch.md). Owners and
// collaborators pick from the account's list (#461) or type an id; the hub switches the running
// conversation where the CLI can and confirms it, or stores the pick for the next restart, and
// this says which before anything is pressed. Viewers see the model only. A click on a listed model
// is the pick (#783); only an id typed by hand needs the button, since half an id is no pick.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../../api.js'
import { capabilityText, modelOptions } from '../../lib/model-catalog.js'
import { newerModel } from '../../lib/newer-model.js'
import { currentModel, switchErrorText, switchModeNote, validModelId } from '../../lib/model-switch.js'

const progress = useProgressWarnings()
const props = defineProps({
  session: { type: Object, required: true },
  // An older image says nothing. A supported one sends null while the footer is hidden.
  effort: { type: String, default: undefined },
  effortDropped: Boolean,
  // Why a switch would be refused now (lib/model-switch.js busyReason), '' when it would not.
  busy: { type: String, default: '' },
  // 'up' opens the picker above the chip: at the bottom of the conversation a panel opening
  // downwards ends below the window's edge. 'inline' opens it in the flow under the chip, inside
  // the ⋯ menu's panel, which scrolls and would clip a floating one (#712).
  placement: { type: String, default: 'down' },
  // Injected by tests; the app uses the hub API.
  client: { type: Object, default: () => api }
})
const emit = defineEmits(['switched'])

const view = ref(null)
const open = ref(false)
const draft = ref('')
const applying = ref(false)
const result = ref(null)
const confirmed = ref('')
const listId = `session-models-${Math.random().toString(36).slice(2, 10)}`
const root = ref(null)
const models = computed(() => modelOptions(view.value))
// Keep the report out of the editable value. Only a pick or typed id can start a model.
const current = computed(() => currentModel(view.value, confirmed.value))
const reported = computed(() => confirmed.value || props.session.reportedModel)
const shown = computed(() => reported.value || current.value)
const listed = computed(() => models.value.find(m => m.id === shown.value) ||
  // The default and a named alias can resolve to the same id.
  models.value.find(m => !m.isDefault && m.resolvedId === shown.value) ||
  models.value.find(m => m.resolvedId === shown.value))
const highlighted = computed(() => listed.value?.id || shown.value)
const label = computed(() => listed.value?.label || shown.value || 'CLI default')
const levelNames = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' }
const effortModel = computed(() => {
  const active = listed.value || (!shown.value && models.value.find(row => row.isDefault))
  // The picker's "default" is not a startup model id.
  if (active?.id !== 'default') return active
  return active.resolvedId && models.value.find(row => !row.isDefault && row.resolvedId === active.resolvedId)
})
const levels = computed(() => {
  if (!view.value?.canSwitchEffort || props.effort === undefined || mode.value !== 'live'
    || !['Claude', 'Codex'].includes(props.session.agent)) return []
  return (effortModel.value?.capabilities?.reasoningEfforts || []).filter(level =>
    Object.hasOwn(levelNames, level) && (props.session.agent === 'Codex' || level !== 'ultra'))
})
const normal = computed(() => levels.value.filter(level => ['low', 'medium', 'high'].includes(level)))
const higher = computed(() => levels.value.filter(level => !normal.value.includes(level)))
const currentEffort = computed(() => levels.value.includes(props.effort) ? props.effort : '')
const matchesSelected = computed(() => {
  const selected = view.value?.selected
  return selected === reported.value || models.value.some(m => m.id === selected && m.resolvedId === reported.value)
})
const detail = computed(() => {
  if (!reported.value) return ''
  const selected = view.value?.selected
  if (!selected) return 'CLI default'
  if (matchesSelected.value) return ''
  return (mode.value === 'restart' ? 'From the next restart: ' : 'Selected: ') + selected
})
const heading = computed(() => mode.value === 'live' ? 'Model from the next message on' : 'Model from the next restart on')
const chipTitle = computed(() => description.value + newerText.value + (unread.value ? '' : ` — ${switchModeNote(mode.value, props.session.agent)}`))
const description = computed(() => [
  label.value, levelNames[currentEffort.value], shown.value !== label.value && shown.value, detail.value
].filter(Boolean).join(' · '))
// Only for people who can act on it, and not while another pick already waits for the restart.
const newerListed = computed(() => canSwitch.value && !pending.value && props.session.authMode !== 'CustomEndpoint'
  ? newerModel(view.value, reported.value) : null)
// The dot needs the account the list belongs to: collaborators are not told it, and after a restart
// their tab slept through, the list could be another account's. The entry in the picker needs only
// the list read for this opening.
const newer = computed(() => props.session.credentialId || props.session.resolvedCredentialId ? newerListed.value : null)
const newerEntry = computed(() => readForOpening.value ? newerListed.value : null)
const newerText = computed(() => newer.value
  ? ` · newer: ${newer.value.name}${mode.value === 'restart' ? ', from the next restart' : ''}` : '')
const mode = computed(() => view.value?.switchMode || 'unsupported')
// Whether this person may switch is part of the answer. Without one the button only offers to read again.
const unread = computed(() => !view.value && failed.value)
const canSwitch = computed(() => view.value?.canSwitch === true && mode.value !== 'unsupported')
const choice = computed(() => String(draft.value || '').trim())
// Pinning the active model or reverting a pending restart is still a change.
const unchanged = computed(() => !!choice.value && choice.value === view.value?.selected &&
  (!reported.value || matchesSelected.value))
const pending = computed(() => mode.value === 'restart' && reported.value && !matchesSelected.value
  ? view.value?.selected : null)
const blocked = computed(() => mode.value === 'live' && !!props.busy)
const ready = computed(() => canSwitch.value && !applying.value && validModelId(choice.value) && !unchanged.value && !blocked.value)

let generation = 0
// The last read failed. The button stays, on the reported model; only the list is missing.
const failed = ref(false)
// Whether the list was read since the picker was opened.
const readForOpening = ref(false)
// Counts the starts this chip has stood for. What was asked for an earlier one says nothing about the
// current one: neither its list nor its confirmed switch.
let target = 0
function withoutList() { return view.value && { ...view.value, selected: props.session.modelName || null, freshness: 'unknown', catalog: null } }
function startOver(sameAgent) {
  target += 1
  view.value = sameAgent ? withoutList() : null
  confirmed.value = ''
  result.value = null
  open.value = false
  applying.value = false
  void load()
}
async function load() {
  const asked = ++generation
  readForOpening.value = false
  try {
    const answer = await props.client.sessionModels(props.session.id)
    if (asked !== generation) return
    const held = open.value && root.value?.contains(document.activeElement)
    view.value = answer
    failed.value = false
    // Opened to read again, and the answer is that this person only reads.
    if (!canSwitch.value) open.value = false
    readForOpening.value = open.value
    if (held && !open.value) { await nextTick(); root.value?.querySelector('[data-model-readonly]')?.focus() }
  } catch {
    if (asked !== generation) return
    view.value = withoutList()
    failed.value = true
  }
}
// A restart or an edit stores another model; the bar follows the session row.
watch(() => props.session.modelName, value => {
  if (view.value) view.value = { ...view.value, selected: value || null }
  if (confirmed.value && confirmed.value !== value && props.session.agent !== 'OpenClaw') confirmed.value = ''
})
watch(() => [props.session.id, props.session.agent, props.session.authMode].join('|'), () => { failed.value = false; startOver(false) })
// The hub files the list under the account the session was started on. Without a pinned account a
// restart can resolve to another default, and only resolvedCredentialId tells.
watch(() => [props.session.credentialId, props.session.resolvedCredentialId].join('|'), () => startOver(true))
watch(() => props.session.phase, (now, before) => { if (before && now !== before) startOver(true) })
// Only a new start takes the report away.
watch(() => props.session.reportedModel, value => {
  confirmed.value = ''
  if (!value) startOver(true)
  else if (failed.value) void load()
})
onMounted(load)

// Read again on every open: the list the bar loaded with may predate the agent's first report
// (#461 pushes one shortly after the CLI started), and the hub answers from its cache.
function toggle() {
  open.value = !open.value
  if (open.value) { draft.value = current.value; result.value = null; void load() }
}
function pick(id) { draft.value = id; void apply() }
function apply() { return submit() }
function changeEffort(event) {
  const level = event.target.value
  event.target.value = currentEffort.value
  if (levels.value.includes(level) && level !== currentEffort.value) void submit(level)
}
async function submit(level) {
  if (level ? !canSwitch.value || applying.value || blocked.value : !ready.value) return
  const asked = target
  const model = level ? effortModel.value.id : choice.value
  if (mode.value === 'restart' && !await progress.confirm(props.session.id, 'Save')) return
  if (asked !== target) return
  const from = root.value?.contains(document.activeElement)
  applying.value = true
  result.value = null
  try {
    const outcome = level
      ? await props.client.switchSessionModel(props.session.id, model, level)
      : await props.client.switchSessionModel(props.session.id, model)
    if (asked !== target) return
    if (outcome.mode === 'live') {
      confirmed.value = outcome.model
      result.value = { tone: 'ok', text: level ? 'Thinking effort updated for this session.' : `Now on ${outcome.model}.${outcome.confirmation ? ` The agent said: “${outcome.confirmation}”` : ''}` }
    } else {
      result.value = { tone: 'ok', text: `Saved: ${outcome.model} is used from the next restart.` }
    }
    if (view.value && props.session.agent !== 'OpenClaw') view.value = { ...view.value, selected: outcome.model }
    emit('switched', outcome)
  } catch (error) {
    if (asked !== target) return
    result.value = { tone: 'warn', text: switchErrorText(error?.code, error?.detail), code: error?.code || '' }
  } finally {
    if (asked === target) applying.value = false
    // Disabled while it is applied, the pressed option lost the focus.
    if (asked === target && from && open.value) { await nextTick(); if (document.activeElement === document.body) root.value?.querySelector('[data-model-switch-option][aria-pressed="true"], [data-model-switch-input]')?.focus() }
  }
}
// On the document: after a switch the button that had focus is disabled, focus falls back to the
// page, and an Escape handled only inside the picker would leave it open.
function onKey(event) {
  if (event.key !== 'Escape' || !open.value) return
  const inside = root.value?.contains(document.activeElement) || document.activeElement === document.body
  open.value = false
  // The option that had the focus goes with the picker.
  if (inside) root.value?.querySelector('[data-model-switch-toggle]')?.focus()
}
// Tab out of the picker closes it; left open it covered the conversation behind the person's back.
function onFocusOut(event) { if (open.value && event.relatedTarget && !root.value?.contains(event.relatedTarget)) open.value = false }
function onOutside(event) {
  if (open.value && root.value && !root.value.contains(event.target)) open.value = false
}
onMounted(() => { document.addEventListener('pointerdown', onOutside); document.addEventListener('keydown', onKey) })
onBeforeUnmount(() => {
  generation += 1
  document.removeEventListener('pointerdown', onOutside)
  document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <div v-if="view || unread" ref="root" class="model-switch" :class="{ inline: placement === 'inline' }" data-model-switch @focusout="onFocusOut">
    <button v-if="canSwitch || unread" type="button" class="chip" data-model-switch-toggle :aria-expanded="open" aria-haspopup="dialog"
      :aria-label="`Model: ${description}${newerText}`" :title="chipTitle" @click="toggle">
      <svg class="mark" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5h8v8H5zM7 2v3M11 2v3M7 13v3M11 13v3M2 7h3M2 11h3M13 7h3M13 11h3" /></svg>
      <span class="value" data-model-current>{{ label }}{{ currentEffort ? " · " + levelNames[currentEffort] : "" }}</span><NavIcon name="up" class="chevron" />
      <span v-if="newer" class="newer-mark" aria-hidden="true" data-model-newer-mark></span>
    </button>
    <span v-else class="chip readonly" tabindex="-1" data-model-readonly :title="`The model this session runs on: ${description}`">
      <span class="value" data-model-current>{{ label }}</span>
    </span>
    <div v-if="open && (canSwitch || unread)" class="pop" :class="placement" role="dialog" :aria-label="unread ? 'Model list' : 'Switch model'" data-model-switch-pop>
      <strong v-if="!unread" class="heading">{{ heading }}</strong>
      <p v-if="reported && !unread" class="note" data-model-report>{{ description }}</p>
      <p v-if="!unread" class="note" :class="mode" data-model-switch-mode>{{ switchModeNote(mode, session.agent) }}</p>
      <p v-if="effortDropped" class="note restart">Could not verify your saved thinking effort. The agent started with its default.</p>
      <div v-if="levels.length" class="effort">
        <label class="heading">Thinking effort
          <select :value="currentEffort" :disabled="applying || blocked" data-model-effort @change="changeEffort">
            <option disabled value="">Choose level</option>
            <option v-for="level in normal" :key="level" :value="level">{{ levelNames[level] }}</option>
            <optgroup v-if="higher.length" label="Uses much more of your allowance">
              <option v-for="level in higher" :key="level" :value="level">{{ levelNames[level] }}</option>
            </optgroup>
          </select>
        </label>
        <p v-if="!view?.selected" class="note">Choosing a level also saves {{ effortModel.id }} for future starts of this session.</p>
        <p class="note">Higher levels take longer and use more of your allowance.</p>
      </div>
      <!-- Above the list, which scrolls: further down the entry could be out of sight. -->
      <button v-if="newerEntry" type="button" class="option newer" data-model-newer :disabled="applying || blocked" @click="pick(newerEntry.id)">
        <span class="about"><span class="name">Switch to {{ newerEntry.name }}</span>
          <span class="caps">Newer model of the same family{{ mode === 'restart' ? ', from the next restart' : '' }}</span></span>
        <span class="newer-mark" aria-hidden="true"></span>
      </button>
      <ul v-if="models.length" class="options" aria-label="Models this account offers">
        <li v-for="model in models" :key="model.id">
          <button type="button" class="option" :class="{ on: model.id === highlighted }" :aria-pressed="model.id === highlighted"
            :disabled="applying || (blocked && model.id !== highlighted)" :data-model-switch-option="model.id" @click="pick(model.id)">
            <span class="about"><span class="name">{{ model.id }}<span v-if="pending && model.id === highlighted" class="tag"> · in use</span>
                <span v-else-if="pending && model.id === pending" class="tag"> · from the next restart</span>
                <span v-else-if="model.isDefault && model.id !== highlighted" class="tag"> · default</span></span>
              <span v-if="model.description || capabilityText(model)" class="caps">{{ model.description || capabilityText(model) }}</span></span>
            <svg v-if="model.id === highlighted" aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 9.500 3.500 3.500L14 5.500" /></svg>
          </button>
        </li>
      </ul>
      <div v-else-if="failed" class="unread" role="status" data-model-list-failed>
        <span>The model list could not be read.</span>
        <button type="button" data-model-list-retry @click="load">Try again</button>
      </div>
      <p v-else class="note muted">No list for this account yet; type the model id.</p>
      <div v-if="!unread" class="row">
        <input v-model="draft" class="mono" :list="listId" aria-label="Another model id" placeholder="Another model id" autocomplete="off"
          spellcheck="false" data-model-switch-input @keydown.enter.prevent="apply" />
        <button type="button" class="primary" data-model-switch-apply :disabled="!ready" @click="apply">
          {{ applying ? (mode === 'live' ? 'Switching…' : 'Saving…') : mode === 'live' ? 'Switch' : 'Save for restart' }}</button>
      </div>
      <datalist :id="listId"><option v-for="model in models" :key="model.id" :value="model.id" /></datalist>
      <small v-if="blocked && !applying" class="status warn" data-model-switch-busy>{{ switchErrorText(busy) }}</small>
      <small v-if="result" class="status" :class="result.tone" role="status" data-model-switch-result :data-code="result.code || null">{{ result.text }}</small>
    </div>
  </div>
</template>

<style scoped>
.model-switch { position: relative; display: inline-flex; }
.chip { display: inline-flex; align-items: center; gap: 6px; max-width: 280px; padding: 5px 10px; border: 1px solid var(--border-2); border-radius: 8px; background: none; color: var(--text); font-size: 12px; }
.chip.readonly { color: var(--muted); }
/* In the button's own padding, so it takes no width on the smallest phone. Inside rather than over
   the corner: the composer's button has no border, and the dot looked like it belonged to nothing. */
.chip { position: relative; }
.newer-mark { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
.chip .newer-mark { position: absolute; top: 4px; right: 4px; }
.mark { display: none; }
/* The smallest phones left one letter of the name. The button's own name still says it all. */
@container chat (max-width: 340px) { button.chip .mark { display: block; } button.chip .value { display: none; } }
.chip .value { font-weight: 600; }
.chevron { width: 16px; height: 16px; }
.chip .value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.effort .heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.effort select { max-width: 55%; }
.pop { max-height: 75dvh; overflow-y: auto; position: absolute; z-index: 30; top: calc(100% + 6px); right: 0; width: min(340px, calc(100vw - 32px)); box-sizing: border-box; padding: 12px; border: 1px solid var(--border); border-radius: 18px; background: var(--panel); box-shadow: 0 8px 28px var(--shadow-lg); }
.pop.up { top: auto; bottom: calc(100% + 8px); }
.model-switch.inline { flex-direction: column; align-items: flex-start; max-width: 100%; }
.pop.inline { position: static; width: 100%; box-sizing: border-box; margin-top: 6px; box-shadow: none; }
/* The picker's rows sit close together and the panel can scroll, so on a touch screen each reserves
   the whole touch height rather than reaching past its edge (#654, review of #713). */
@media (pointer: coarse) { .pop :is(button, input, select) { min-height: var(--composer-hit, 44px); box-sizing: border-box; } }
.heading { display: block; margin: 0 4px 4px; color: var(--muted); font-size: 14px; font-weight: 500; }
.note { overflow-wrap: anywhere; margin: 0 4px 8px; font-size: 12px; line-height: 1.5; color: var(--muted-3); }
.note.restart { color: var(--warn); }
.options { display: flex; flex-direction: column; gap: 3px; max-height: 220px; overflow-y: auto; margin: 0 0 8px; padding: 0; list-style: none; }
.option { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 6px 12px; border: 0; border-radius: 12px; background: none; color: var(--text); font-size: 15px; text-align: left; }
.option:disabled { color: var(--muted); cursor: default; }
.about { flex: 1; min-width: 0; line-height: 1.3; }
.name { display: block; font-weight: 600; overflow-wrap: anywhere; }
.option:hover { background: var(--panel-2); }
.option.on { background: var(--soft); }
.option.newer { margin-bottom: 8px; border: 1px solid var(--border-2); }
.newer .caps { font-weight: 400; }
.tag { color: var(--muted); font-weight: 400; font-size: 13px; }
.caps { display: block; color: var(--muted); font-size: 13px; }
.unread { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 0 4px 8px; color: var(--muted); font-size: 13px; }
.unread button { flex: 0 0 auto; padding: 6px 10px; border-radius: 8px; font-size: 12px; }
.row { display: flex; gap: 6px; }
.row input { flex: 1 1 auto; min-width: 0; padding: 6px 8px; font-size: 12px; }
.row button { flex: 0 0 auto; padding: 6px 10px; font-size: 12px; border-radius: 8px; }
.status { display: block; margin-top: 8px; font-size: 11px; line-height: 1.5; color: var(--muted-3); }
.status.ok { color: var(--ok); }
.status.warn { color: var(--warn); }
/* As specific as .pop.up: weaker, its bottom offset won and put the picker above the phone's screen. */
@media (max-width: 640px) { .pop:not(.inline) { position: fixed; top: auto; bottom: 12px; left: 16px; right: 16px; width: auto; } }
</style>
