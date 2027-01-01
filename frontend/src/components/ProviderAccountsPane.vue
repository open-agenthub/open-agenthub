<script setup>
import { nextTick, onMounted, ref } from 'vue'
import { api } from '../api.js'
import { accountLimitLabel, accountsFor, agentOptions, isAccountExhausted } from '../lib/agent.js'
import { accountValidity, endedDefaultNote, isEndedToken, isRefusedToken, isSetupToken } from '../lib/setup-token.js'
import SetupTokenForm from './SetupTokenForm.vue'
import SessionMenu from './workspace/SessionMenu.vue'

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
// The last refresh failed: what is shown is the list from before it.
const stale = ref(false)
const error = ref('')
// Which row is mid-action, so only that row shows progress.
const busy = ref('')
const editing = ref(null)
const draftLabel = ref('')

let loads = 0
async function load() {
  const mine = ++loads
  try {
    const found = (await api.listProviderAccounts()) || {}
    // An older answer that arrives late would bring back the list from before the last change.
    if (mine !== loads) return
    accounts.value = found
    listed.value = true
    stale.value = false
  } catch {
    // Without the list an open form would go too, with what is typed in it. Only a page that never had one uses `status`.
    if (mine === loads) stale.value = listed.value
  }
}
async function retry() {
  await load()
  await nextTick()
  // The button is gone then. Somebody who went on elsewhere stays there.
  if (!stale.value && document.activeElement === document.body) await focus('[data-add-setup-token]')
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

// A setup token: `form` is '', 'new', or the id of the account whose token is replaced.
const form = ref('')
const note = ref('')
const removing = ref('')
const root = ref(null)
// The first match that takes it: on a phone some of a row's buttons are in its menu instead.
async function focus(selector) {
  await nextTick()
  for (const element of root.value?.querySelectorAll(selector) || []) {
    element.focus()
    if (document.activeElement === element) return
  }
}
function openForm(id) {
  removing.value = ''
  note.value = ''
  form.value = id
}
function closeForm() {
  const id = form.value
  form.value = ''
  return focus(id === 'new' ? '[data-add-setup-token]' : `[data-provider-account="${id}"] [data-token-replace]`)
}
const sessions = n => n === 1 ? 'One session' : `${n} sessions`
const storing = ref(false)
async function store(body) {
  const id = form.value
  let result
  storing.value = true
  try {
    result = id === 'new' ? await api.addSetupToken(body) : await api.replaceSetupToken(id, body)
  } finally {
    storing.value = false
  }
  const { restarted = 0, failed = 0 } = result || {}
  note.value = (id === 'new' ? 'Token stored.' : 'Token replaced.')
    + (restarted ? ` ${sessions(restarted)} restarted with it.` : '')
    + (failed ? ` ${sessions(failed)} could not be reached and will use it after the next start.` : '')
  // Before the list is loaded: by then another form can be open, with something typed in it.
  await closeForm()
  await load()
  emit('changed')
}
// Another plan may pay from then on, so it is said before.
const afterRemoval = agent => accountsFor(accounts.value, agent).length > 1
  ? 'After that, sessions for which you chose this account need a new choice. The others use your default account or another one that is available, and its plan pays.'
  : 'After that, they need another account.'
// A sign-in can be made again in a session. A token is gone for good, so this asks first.
function askRemove(agent, account) {
  if (!isSetupToken(account)) return remove(agent, account)
  form.value = ''
  note.value = ''
  removing.value = account.id
  return focus('[data-remove-keep]')
}
function keep(id) {
  removing.value = ''
  return focus(`[data-provider-account="${id}"] :is([data-account-remove], [data-session-menu-toggle])`)
}
async function removeToken(agent, account) {
  await remove(agent, account)
  removing.value = ''
  await focus('[data-add-setup-token]')
}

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
  <div ref="root" class="accounts" data-provider-accounts>
    <div class="head">
      <small>Sign-in happens inside an Interactive session; every login is kept as an account you can pick per session.</small>
    </div>
    <p v-if="stale" class="stale" role="status" data-accounts-stale>The list could not be refreshed and may be out of date.
      <button type="button" data-accounts-retry @click="retry">Try again</button></p>
    <section v-for="agent in providers" :key="agent" class="provider" :data-provider-accounts-for="agent">
      <div class="provider-name">{{ agent }}</div>
      <template v-if="accountsFor(accounts, agent).length">
        <small :data-credential-status="statusKey[agent]">
          {{ accountsFor(accounts, agent).length === 1 ? `One ${agent} account is` : `${accountsFor(accounts, agent).length} ${agent} accounts are` }} stored.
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
                <span v-if="isSetupToken(account)" class="badge kind" data-account-kind>setup token</span>
                <span v-if="isAccountExhausted(account)" class="badge limit" data-account-exhausted
                  :title="account.exhaustedReason || ''">{{ accountLimitLabel(account) }}</span>
              </template>
              <span v-if="identity(account)" class="identity" data-account-identity>{{ identity(account) }}</span>
              <span v-if="accountValidity(account)" class="until" :class="{ warn: accountValidity(account).warn }" data-account-validity>{{ accountValidity(account).text }} {{ endedDefaultNote(account, accountsFor(accounts, agent)) }}</span>
            </div>
            <div class="actions" :class="{ token: isSetupToken(account) }">
              <template v-if="editing === `${agent}/${account.id}`">
                <button type="button" class="chip" data-account-save-label :disabled="busy === `${agent}/${account.id}`"
                  @click="saveLabel(agent, account)">save</button>
                <button type="button" class="chip" data-account-cancel-label @click="editing = null">cancel</button>
              </template>
              <template v-else>
                <button v-if="isAccountExhausted(account)" type="button" class="chip" data-account-clear-exhausted
                  :disabled="busy === `${agent}/${account.id}`" @click="clearExhausted(agent, account)">clear limit</button>
                <button type="button" class="chip" data-account-rename @click="startRename(agent, account)">rename</button>
                <button v-if="isSetupToken(account)" type="button" class="chip replace" data-token-replace :disabled="storing"
                  :aria-label="`Replace token of ${account.label}`" @click="openForm(account.id)">replace token</button>
                <button v-if="!account.isDefault && !isEndedToken(account)" type="button" class="chip" data-account-make-default
                  :disabled="busy === `${agent}/${account.id}`" @click="makeDefault(agent, account)">make default</button>
                <button type="button" class="chip del" data-account-remove :disabled="busy === `${agent}/${account.id}` || storing && isSetupToken(account)"
                  :aria-label="`Remove stored ${agent} login ${account.label}`"
                  @click="askRemove(agent, account)">{{ busy === `${agent}/${account.id}` ? 'removing…' : 'remove ✕' }}</button>
                <!-- On a phone four buttons would fill two lines of every row. -->
                <SessionMenu v-if="isSetupToken(account)" class="row-menu" placement="sidebar" :label="`More for ${account.label}`">
                  <button type="button" class="menu-item" data-menu-closes data-menu-rename @click="startRename(agent, account)">Rename</button>
                  <button v-if="!account.isDefault && !isEndedToken(account)" type="button" class="menu-item" data-menu-closes data-menu-default
                    @click="makeDefault(agent, account)">Make default</button>
                  <button type="button" class="menu-item del" data-menu-closes data-menu-remove :disabled="storing" @click="askRemove(agent, account)">Remove</button>
                </SessionMenu>
              </template>
            </div>
            <div v-if="removing === account.id" class="ask" role="group" :aria-label="`Remove ${account.label}?`" data-remove-ask>
              <p><strong>Remove “{{ account.label }}”?</strong> Running sessions on it go on until they are restarted or switched. {{ afterRemoval(agent) }} This does not make the token invalid: do that in your Claude account settings.</p>
              <span><button type="button" data-remove-keep @click="keep(account.id)">Keep</button><button type="button" class="danger"
                data-remove-confirm :disabled="!!busy" @click="removeToken(agent, account)">Remove</button></span>
            </div>
            <SetupTokenForm v-if="form === account.id" class="replace-form" :account="account" :save="store" @cancel="closeForm" />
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
      <template v-if="agent === 'Claude' && listed">
        <p v-if="note" class="note" role="status" data-setup-note>{{ note }}</p>
        <SetupTokenForm v-if="form === 'new'" :save="store" @cancel="closeForm" />
        <button v-else type="button" class="add" data-add-setup-token :disabled="storing" @click="openForm('new')">Add setup token</button>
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
.badge.kind { color: var(--accent); border-color: var(--accent); }
.until { flex-basis: 100%; color: var(--muted); font-size: 12px; }
.until.warn { color: var(--warn); }
.stale { margin: 0 0 10px; color: var(--warn); font-size: 13px; }
.stale button { margin-left: 6px; min-height: 32px; }
.note { margin: 10px 0 0; font-size: 13px; }
.add { margin-top: 10px; min-height: 36px; }
.ask, .replace-form { flex-basis: 100%; }
.ask { padding-top: 8px; border-top: 1px solid var(--border-2); font-size: 13px; }
.ask p { margin: 0 0 8px; }
.ask span { display: flex; justify-content: flex-end; gap: 8px; }
.ask .danger { border-color: var(--danger); color: var(--danger); }
.row-menu { display: none; }
.menu-item { min-height: 44px; padding: 6px 12px; border: 0; background: none; color: var(--text); font-size: 14px; font-weight: 500; text-align: left; }
.menu-item:is(:hover, :focus-visible) { background: var(--panel-2); }
.menu-item.del { color: var(--danger); }
.row:has(.ask), .row:has(.replace-form) { flex-wrap: wrap; }
.badge.limit { color: var(--warn); border-color: var(--warn); }
.identity { font-family: var(--mono); font-size: 11px; color: var(--muted-3); overflow: hidden; text-overflow: ellipsis; }
.actions { display: flex; gap: 6px; flex-shrink: 0; }
.chip {
  width: auto; font-family: var(--mono); font-size: 10px; cursor: pointer; background: none;
  color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; min-height: 26px;
}
.chip:hover { border-color: var(--accent); color: var(--accent); }
.chip.del { color: var(--danger); border-color: var(--border); }
.chip.del:hover { border-color: var(--danger); }
.provider > small .chip { margin-left: 8px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
@media (max-width: 600px) {
  .row { flex-wrap: wrap; }
  .actions { flex-wrap: wrap; flex-shrink: 1; }
  .actions.token > .chip:not(.replace, [data-account-clear-exhausted], [data-account-save-label], [data-account-cancel-label]) { display: none; }
  .row-menu { display: block; }
  .row-menu :deep(.menu-btn) { width: 44px; height: 44px; }
}
@media (pointer: coarse), (max-width: 760px) {
  .add, .ask button, .stale button { min-height: 44px; }
  .row .chip { min-height: 44px; min-width: 44px; padding-inline: 12px; font-size: 12px; }
}
</style>
