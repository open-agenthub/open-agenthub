<script setup>
import { nextTick, onMounted, ref } from 'vue'
import { api } from '../../frontend/src/api.js'
import { accountLimitLabel, accountsFor, agentOptions, isAccountExhausted } from '../../frontend/src/lib/agent.js'

/**
 * The stored provider logins, as accounts: one list per agent with label, identity, default
 * marker and the three things a person can do to a login the product never lets them type in —
 * rename it, make it the default for new sessions, forget it.
 *
 * `status` is the plain credential-status booleans. They are the fallback when the accounts
 * listing is unavailable (an older backend, a failed request): a stored login is then still
 * shown as stored and can still be removed, which is what the dialog offered before accounts.
 */
const props = defineProps({ status: { type: Object, default: () => ({}) } })
const emit = defineEmits(['changed'])

const providers = agentOptions.map(option => option.value)
const statusKey = { Claude: 'claudeSubscription', Codex: 'codexSubscription', Cursor: 'cursorSubscription', OpenClaw: 'openclawSubscription', OpenCode: 'opencodeSubscription' }

const accounts = ref({})
const listed = ref(false)
const error = ref('')
// --- design of #1103: a setup token is an account beside the sign-ins -----------------------------
const day = 864e5
const isToken = account => account.kind === 'setup-token'
const date = value => new Date(value).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })
function validity(account) {
  if (!isToken(account)) return account.needsLogin ? { warn: true, text: 'No longer accepted. Sign in again in a session.' } : null
  if (account.needsLogin) return { warn: true, text: 'Claude no longer accepts this token. Replace it with a new one.' }
  if (!account.expiresAt) return { text: 'No expiry date given' }
  const left = Math.ceil((Date.parse(account.expiresAt) - Date.now()) / day)
  return left <= 0 ? { warn: true, text: `Expired on ${date(account.expiresAt)}. Replace it with a new one.` }
    : left <= 30 ? { warn: true, text: `Expires in ${left} days, on ${date(account.expiresAt)}` } : { text: `Expires on ${date(account.expiresAt)}` }
}
const form = ref(null), formError = ref(''), removing = ref(''), tokenField = ref(null)
async function openForm(account = null) { removing.value = ''; formError.value = ''; form.value = { id: account?.id || '', was: account?.label || '', label: account?.label || '', token: '', expires: '' }; await nextTick(); document.querySelector(account ? '[data-setup-token]' : '[data-setup-label]')?.focus() }
function inAYear() { form.value.expires = new Date(Date.now() + 365 * day).toISOString().slice(0, 10) }
function store() {
  const token = form.value.token.trim()
  if (/^sk-ant-api/.test(token)) formError.value = 'This is an API key, not a setup token. Store it under “API keys” above.'
  else if (!/^sk-ant-oat\d\d-\S{20,}$/.test(token)) formError.value = 'This does not look like a setup token. It starts with sk-ant-oat01- and has no spaces.'
  else form.value = null
}

// Which row is mid-action, so only that row shows progress.
const busy = ref('')
const editing = ref(null)
const draftLabel = ref('')

async function load() {
  try {
    accounts.value = (await api.listProviderAccounts()) || {}
    listed.value = true
  } catch {
    accounts.value = {}
    listed.value = false
  }
}
onMounted(load)

function identity(account) {
  return [account.email, account.organization].filter(Boolean).join(' · ')
}

function startRename(agent, account) {
  editing.value = `${agent}/${account.id}`
  draftLabel.value = account.label
}

async function run(key, action) {
  if (busy.value) return
  busy.value = key
  error.value = ''
  try {
    await action()
    await load()
    emit('changed')
  } catch (e) {
    error.value = e?.message || 'The change could not be saved.'
  } finally {
    busy.value = ''
  }
}

function saveLabel(agent, account) {
  const label = draftLabel.value.trim()
  if (!label || label === account.label) { editing.value = null; return }
  run(`${agent}/${account.id}`, async () => {
    await api.updateProviderAccount(agent, account.id, { label })
    editing.value = null
  })
}

const makeDefault = (agent, account) =>
  run(`${agent}/${account.id}`, () => api.updateProviderAccount(agent, account.id, { isDefault: true }))

const remove = (agent, account) =>
  run(`${agent}/${account.id}`, () => api.deleteProviderAccount(agent, account.id))

// The way out of a wrong limit detection (docs/account-limits.md): the mark is lifted and the
// account goes back into the rotation for new sessions and failovers at once.
const clearExhausted = (agent, account) =>
  run(`${agent}/${account.id}`, () => api.updateProviderAccount(agent, account.id, { clearExhausted: true }))

/**
 * Removes the stored login outright when the listing is not available. Like the per-account
 * removal it is immediate, not staged for save: a credential the user has decided is broken
 * should not survive them closing the dialog without saving.
 */
const removeAll = agent => run(agent, () => api.deleteSubscriptionCredential(agent))
</script>

<template>
  <div class="accounts" data-provider-accounts>
    <div class="head">
      <label>Provider logins</label>
      <small>Sign-in happens inside an Interactive session; every login is kept as an account you can pick per session.</small>
    </div>
    <section v-for="agent in providers" :key="agent" class="provider" :data-provider-accounts-for="agent">
      <div class="provider-name">{{ agent }}</div>
      <template v-if="accountsFor(accounts, agent).length">
        <small :data-credential-status="statusKey[agent]">
          {{ accountsFor(accounts, agent).length === 1 ? 'One' : accountsFor(accounts, agent).length }} {{ agent }} subscription
          {{ accountsFor(accounts, agent).length === 1 ? 'login is' : 'logins are' }} stored.
        </small>
        <ul class="list">
          <li v-for="account in accountsFor(accounts, agent)" :key="account.id" class="row" :data-provider-account="account.id">
            <div class="who">
              <template v-if="editing === `${agent}/${account.id}`">
                <input v-model="draftLabel" data-account-label-input maxlength="80" aria-label="Account label"
                  @keydown.enter.prevent="saveLabel(agent, account)" @keydown.esc.prevent="editing = null" />
              </template>
              <template v-else>
                <span class="label" data-account-label>{{ account.label }}</span>
                <span v-if="account.isDefault" class="badge" data-account-default>default</span>
                <span v-if="isToken(account)" class="badge kind">setup token</span>
                <span v-if="isAccountExhausted(account)" class="badge limit" data-account-exhausted
                  :title="account.exhaustedReason || ''">{{ accountLimitLabel(account) }}</span>
              </template>
              <span v-if="identity(account)" class="identity" data-account-identity>{{ identity(account) }}</span>
              <span v-if="validity(account)" class="until" :class="{ warn: validity(account).warn }">{{ validity(account).text }}</span>
            </div>
            <div class="actions">
              <template v-if="editing === `${agent}/${account.id}`">
                <button type="button" class="chip" data-account-save-label :disabled="busy === `${agent}/${account.id}`"
                  @click="saveLabel(agent, account)">save</button>
                <button type="button" class="chip" data-account-cancel-label @click="editing = null">cancel</button>
              </template>
              <template v-else>
                <button v-if="isAccountExhausted(account)" type="button" class="chip" data-account-clear-exhausted
                  :disabled="busy === `${agent}/${account.id}`" @click="clearExhausted(agent, account)">clear limit</button>
                <button type="button" class="chip" data-account-rename @click="startRename(agent, account)">rename</button>
                <button v-if="isToken(account)" type="button" class="chip" data-token-replace @click="openForm(account)">replace token</button>
                <button v-if="!account.isDefault" type="button" class="chip" data-account-make-default
                  :disabled="busy === `${agent}/${account.id}`" @click="makeDefault(agent, account)">make default</button>
                <button type="button" class="chip del" data-account-remove :disabled="busy === `${agent}/${account.id}`"
                  :aria-label="`Remove stored ${agent} login ${account.label}`"
                  @click="isToken(account) ? (form = null, removing = account.id) : remove(agent, account)">{{ busy === `${agent}/${account.id}` ? 'removing…' : 'remove ✕' }}</button>
              </template>
            </div>
            <div v-if="removing === account.id" class="ask" role="group" aria-label="Remove this token?">
              <p><strong>Remove “{{ account.label }}”?</strong> {{ account.sessions ? `${account.sessions} running sessions use it. They go on until they are restarted or switched, then they need another account.` : 'No running session uses it.' }} This does not make the token invalid: do that in your Claude account settings.</p>
              <span><button type="button" @click="removing = ''">Keep</button><button type="button" class="danger" @click="removing = ''">Remove</button></span>
            </div>
          </li>
        </ul>
      </template>
      <small v-else-if="!listed && status[statusKey[agent]]" :data-credential-status="statusKey[agent]">
        {{ agent }} subscription login is stored (sign-in happens in an Interactive session).
        <button type="button" class="chip del" :data-remove-subscription="agent"
          :disabled="busy === agent" :aria-label="`Remove stored ${agent} subscription login`"
          @click="removeAll(agent)">{{ busy === agent ? 'removing…' : 'remove ✕' }}</button>
      </small>
      <small v-else :data-credential-status="statusKey[agent]">
        No {{ agent }} subscription login is stored yet. Sign in during an Interactive {{ agent }} session.
      </small>
      <template v-if="agent === 'Claude'">
        <button v-if="!form" type="button" class="add" data-add-setup-token @click="openForm()">Add setup token</button>
        <form v-else class="token-form" aria-labelledby="setup-token-title" @submit.prevent="store">
          <h5 id="setup-token-title">{{ form.id ? `Replace the token of “${form.was}”` : 'Add a Claude setup token' }}</h5>
          <p v-if="form.id">Running sessions on this account restart with the new token and go on with their conversation.</p>
          <ol v-else>
            <li>On your own computer, run <code>claude setup-token</code> and sign in.</li>
            <li>Copy the token it prints and paste it here.</li>
          </ol>
          <div class="fields">
            <label v-if="!form.id">Name<input v-model="form.label" data-setup-label maxlength="80" placeholder="Build server" autocomplete="off" /></label>
            <label>Token<input v-model="form.token" ref="tokenField" data-setup-token type="password" autocomplete="off" spellcheck="false" placeholder="sk-ant-oat01-…" :aria-describedby="formError ? 'setup-token-error' : null" :aria-invalid="!!formError" /></label>
            <label>Expires (optional)<span class="date"><input v-model="form.expires" type="date" /><button type="button" @click="inAYear">In one year</button></span></label>
          </div>
          <p v-if="formError" id="setup-token-error" class="warn" role="alert">{{ formError }}</p>
          <details :open="!form.id"><summary>What is different from a sign-in</summary>
            <ul>
              <li>It works for about a year and cannot be renewed. AgentHub reminds you before the date you enter.</li>
              <li>It can only ask Claude for answers. Remote Control and your plan’s name are not available.</li>
              <li>Claude Code does not know your plan, so it may start with another default model. Choose the model in the task if that matters.</li>
              <li>It counts against the same usage limits as your plan.</li>
            </ul></details>
          <div class="send"><button type="button" @click="form = null">Cancel</button><button type="submit" class="primary" data-setup-store :disabled="!form.token.trim() || (!form.id && !form.label.trim())">{{ form.id ? 'Replace token' : 'Store token' }}</button></div>
          <small>Nobody can read the token here again, not even you.</small>
        </form>
      </template>
    </section>
    <p v-if="error" class="err" data-provider-accounts-error>{{ error }}</p>
  </div>
</template>

<style scoped>
.accounts { margin-bottom: 14px; }
.head small { display: block; margin: 5px 0 10px; color: var(--muted-3); font-size: 11px; line-height: 1.4; }
.provider { padding: 10px 0; border-top: 1px solid var(--border); }
.provider-name { font-size: 13px; font-weight: 700; color: var(--text); }
.provider > small { display: block; margin-top: 4px; color: var(--muted-3); font-size: 11px; line-height: 1.4; }
.list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--border-2); border-radius: var(--radius); background: var(--input); }
.who { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; }
.who input { width: 220px; max-width: 100%; }
.label { font-size: 13px; font-weight: 700; color: var(--strong); }
.badge { font-family: var(--mono); font-size: 10px; color: var(--ok); border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; }
.badge.limit { color: var(--warn); border-color: var(--warn); }
.chip { min-height: 26px; }
.badge.kind { color: var(--accent); border-color: var(--accent); }
.until { flex-basis: 100%; color: var(--muted); font-size: 12px; }
.until.warn, .token-form .warn { color: var(--warn); }
.ask { flex-basis: 100%; padding-top: 8px; border-top: 1px solid var(--border-2); font-size: 13px; }
.row:has(.ask) { flex-wrap: wrap; }
.ask p { margin: 0 0 8px; } .ask span, .send { display: flex; justify-content: flex-end; gap: 8px; }
.add { margin-top: 10px; min-height: 36px; }
.token-form { display: grid; gap: 12px; margin-top: 10px; padding: 14px 16px; border: 1px solid var(--border-2); border-radius: var(--radius); font-size: 14px; }
.token-form h5 { margin: 0; font-size: 15px; } .token-form p, .token-form ol { margin: 0; } .token-form ol { padding-left: 20px; } .token-form code { font: 13px var(--mono); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; } .fields label { margin: 0; } .fields input { margin-top: 4px; }
.date { display: flex; gap: 6px; align-items: end; } .date button { flex: none; min-height: 40px; }
.token-form details { color: var(--muted); font-size: 13px; } .token-form summary { min-height: 24px; cursor: pointer; } .token-form ul { margin: 6px 0 0; padding-left: 18px; } .token-form small { color: var(--muted); font-size: 12px; text-align: right; }
@media (pointer: coarse), (max-width: 760px) { .add, .token-form button, .ask button, .token-form input { min-height: 44px; } .token-form input { font-size: 16px; } .token-form summary { min-height: 44px; padding-block: 12px; box-sizing: border-box; } .row .chip { min-height: 44px; min-width: 44px; padding-inline: 12px; font-size: 12px; } }
.identity { font-family: var(--mono); font-size: 11px; color: var(--muted-3); overflow: hidden; text-overflow: ellipsis; }
.actions { display: flex; gap: 6px; flex-shrink: 0; }
.chip {
  width: auto; font-family: var(--mono); font-size: 10px; cursor: pointer; background: none;
  color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px;
}
.chip:hover { border-color: var(--accent); color: var(--accent); }
.chip.del { color: var(--danger); border-color: var(--border); }
.chip.del:hover { border-color: var(--danger); }
.provider > small .chip { margin-left: 8px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (max-width: 600px) {
  .row { flex-wrap: wrap; }
  .actions { flex-wrap: wrap; flex-shrink: 1; }
}
</style>
