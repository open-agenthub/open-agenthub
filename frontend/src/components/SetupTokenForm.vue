<script setup>
import { computed, onMounted, ref } from 'vue'
import { inOneYear, setupTokenMistake, startsLikeSetupToken } from '../lib/setup-token.js'

/** Adds a Claude setup token, or with `account` replaces the token of that one (docs/claude-setup-token.md). */
// `save` belongs to the page: what it has to do afterwards must also happen when this form is gone by then.
const props = defineProps({ account: { type: Object, default: null }, save: { type: Function, required: true } })
defineEmits(['cancel'])

const label = ref(''), token = ref(''), expires = ref(inOneYear())
const error = ref(''), busy = ref(false)
const problem = computed(() => setupTokenMistake(token.value) || error.value)
const ready = computed(() => !busy.value && startsLikeSetupToken(token.value) && (!!props.account || !!label.value.trim()))
const form = ref(null)
onMounted(() => form.value?.querySelector('input')?.focus())

async function store() {
  if (!ready.value) return
  error.value = ''
  busy.value = true
  try {
    const body = { token: token.value, expiresAt: expires.value || null }
    await props.save(props.account ? body : { ...body, label: label.value.trim() })
    token.value = ''
  } catch (e) {
    error.value = e?.message || 'The token could not be stored.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form ref="form" class="token-form" aria-labelledby="setup-token-title" @submit.prevent="store">
    <h5 id="setup-token-title">{{ account ? `Replace the token of “${account.label}”` : 'Add a Claude setup token' }}</h5>
    <p v-if="account">Running sessions on this account restart with the new token and go on with their conversation.</p>
    <ol v-else>
      <li>On your own computer, run <code>claude setup-token</code> and sign in.</li>
      <li>Copy the token it prints and paste it here.</li>
    </ol>
    <div class="fields">
      <label v-if="!account">Name<input v-model="label" :readonly="busy" data-setup-label maxlength="80" placeholder="Build server" autocomplete="off" /></label>
      <label>Token<input v-model="token" :readonly="busy" data-setup-token type="password" autocomplete="off" spellcheck="false"
        placeholder="sk-ant-oat01-…" :aria-describedby="problem ? 'setup-token-error' : null" :aria-invalid="!!problem" @input="error = ''" /></label>
      <label>Expires<input v-model="expires" :readonly="busy" type="date" data-setup-expires aria-describedby="setup-token-expires-hint" />
        <small id="setup-token-expires-hint">About one year after you created it.</small></label>
    </div>
    <p v-if="problem" id="setup-token-error" class="warn" :role="error ? 'alert' : null" data-setup-problem>{{ problem }}</p>
    <details :open="!account"><summary>What is different from a sign-in</summary>
      <ul>
        <li>It works for about a year and cannot be renewed. When the date you enter comes near, AgentHub shows it here. If a running session uses the account and has a conversation in your chat app, you get a message there too.</li>
        <li>It can only ask Claude for answers. Remote Control and your plan’s name are not available.</li>
        <li>Claude Code does not know your plan, so it may start with another default model. Choose the model in the task if that matters.</li>
        <li>It counts against the same usage limits as your plan.</li>
      </ul></details>
    <div class="send">
      <button type="button" data-setup-cancel :disabled="busy" @click="$emit('cancel')">Cancel</button>
      <button type="submit" class="primary" data-setup-store :disabled="!ready">{{ busy ? 'Storing…' : account ? 'Replace token' : 'Store token' }}</button>
    </div>
    <small>Nobody can read the token here again, not even you.</small>
  </form>
</template>

<style scoped>
.token-form { display: grid; gap: 12px; margin-top: 10px; padding: 14px 16px; border: 1px solid var(--border-2); border-radius: var(--radius); font-size: 14px; }
h5 { margin: 0; font-size: 15px; }
p, ol { margin: 0; }
ol { padding-left: 20px; }
code { font: 13px var(--mono); }
.warn { color: var(--warn); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; }
.fields label { margin: 0; }
.fields input { margin-top: 4px; }
.fields input { min-height: 40px; }
.fields small { display: block; margin-top: 4px; text-align: left; }
.send { display: flex; justify-content: flex-end; gap: 8px; }
details { color: var(--muted); font-size: 13px; }
summary { min-height: 24px; cursor: pointer; }
ul { margin: 6px 0 0; padding-left: 18px; }
small { color: var(--muted); font-size: 12px; text-align: right; }
@media (pointer: coarse), (max-width: 760px) {
  .send button, .fields input { min-height: 44px; }
  /* Below 16px a phone zooms into the page when the field gets the focus. */
  input { font-size: 16px; }
  summary { min-height: 44px; padding-block: 12px; box-sizing: border-box; }
}
</style>
