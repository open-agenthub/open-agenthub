<script setup>
import ActionDialog from './ActionDialog.vue'
// Everything an agent may use, from one place (#783): what is connected, and one button to the
// settings pane that holds it. The rows are built in lib/connections.js.
import { computed, inject, nextTick, onMounted, ref } from 'vue'
import { api, config } from '../api.js'
import { docsUrl } from '../lib/docs.js'
import { connectGitProvider } from '../lib/git-sign-in.js'
import { agentRows, codeRows, kindName, messageRows, replacedToken, toolRows } from '../lib/connections.js'

const actionDialog = ref(null)
const emit = defineEmits(['open'])
const isAdmin = inject('isAdmin', ref(false))

const loaded = ref(false)
const retrying = ref(false)
const data = ref({})
// null means "could not be asked", which a row must not show as "Not connected".
const ask = call => call().catch(() => null)

async function load() {
  const [status, accounts, allowed, providers, servers, chat, slack] = await Promise.all([
    ask(api.getCredentialStatus), ask(api.listProviderAccounts), ask(api.getAllowedAgents),
    config.gitEnabled ? ask(api.gitProviders) : [],
    ask(api.mcpServers),
    config.telegramEnabled || config.signalEnabled ? ask(api.chatMe) : null,
    config.slackEnabled ? ask(api.slackMe) : null
  ])
  data.value = { status, accounts, allowed: allowed?.agents, providers, servers, chat, slack }
  loaded.value = true
}
onMounted(load)
const title = ref(null)
async function retry() {
  if (retrying.value) return
  retrying.value = true
  try { await load() } finally { retrying.value = false }
  // The button is gone once everything answered; the focus must not go with it.
  await nextTick()
  if (!failed.value) title.value?.focus()
}

const groups = computed(() => {
  const { status, accounts, allowed, providers, servers, chat, slack } = data.value
  return [
    { id: 'agents', title: 'Agents', text: 'Who does the work. Use a subscription or an API key.', rows: agentRows(status, accounts, allowed) },
    { id: 'code', title: 'Code', text: 'Where agents clone and push.', rows: codeRows(providers, status, config.gitEnabled) },
    { id: 'tools', title: 'Tools', text: 'What agents can reach besides code.', rows: toolRows(servers, config.browserEnabled) },
    { id: 'messages', title: 'Messages', text: 'Where agents reach you when they have a question.', rows: messageRows(chat, slack, config) }
  ]
})
const failed = computed(() => groups.value.some(group => group.rows.some(row => row.state === 'unknown')))

// --- Rows --------------------------------------------------------------------------------------
const rowError = ref({ id: '', text: '' })
/** A link when the row leads out of the hub, so it can be opened in a new tab like any other. */
const linkOf = row => row.docs ? docsUrl(row.docs) : row.edition && !isAdmin.value ? docsUrl('chat') : null

async function press(row) {
  rowError.value = { id: '', text: '' }
  if (row.edition) return emit('open', 'license')
  if (!row.signIn) return emit('open', row.tab)
  try { await connectGitProvider(row.provider, actionDialog.value) } catch (e) { rowError.value = { id: row.id, text: e?.message || 'The sign-in could not be started.' } }
}

// --- Another Git server ------------------------------------------------------------------------
const server = ref({ kind: 'gitlab', host: '', token: '' })
const busy = ref(false)
const serverError = ref('')
const added = ref('')
const replaces = computed(() => replacedToken(data.value.status, server.value.host))

// Without the list of stored tokens nobody can say whether a new one would overwrite another, so
// the form does not send until the list is there.
const tokensKnown = computed(() => !!data.value.status)
// The hub keeps the type of the token it replaces and ignores another one without a word.
const kind = computed({ get: () => replaces.value?.kind || server.value.kind, set: value => { server.value.kind = value } })
const describedBy = computed(() => [!tokensKnown.value && 'server-unknown', replaces.value && 'server-replaces', serverError.value && 'server-error'].filter(Boolean).join(' ') || null)

async function readStatus() {
  const status = await ask(api.getCredentialStatus)
  // Also when it failed: the older list may lack a token that exists by now.
  data.value = { ...data.value, status }
  return status
}
// Called with the form, not a template ref: inside the v-for a ref is a list. Chromium drops the
// focus from a control that is disabled or removed while it has it.
async function focusField(form, field) {
  await nextTick()
  form.querySelector(`[data-server-${field}]`)?.focus()
}
async function retryStatus(event) {
  if (retrying.value) return
  const form = event.currentTarget.form
  retrying.value = true
  try { if (await readStatus()) await focusField(form, server.value.host.trim() ? 'token' : 'host') } finally { retrying.value = false }
}

async function addServer(event) {
  if (busy.value || !tokensKnown.value) return
  const form = event.currentTarget
  serverError.value = ''; added.value = ''
  const host = server.value.host.trim(), token = server.value.token.trim()
  if (!host || !token) {
    serverError.value = host ? 'Paste an access token.' : 'Enter the server, for example git.example.com.'
    return focusField(form, host ? 'token' : 'host')
  }
  busy.value = true
  const announced = replaces.value?.id
  let field = 'host'
  const changed = () => {
    if (replaces.value?.id === announced) return false
    serverError.value = replaces.value ? `A token for ${host} has been stored in the meantime, so yours was not. Press Replace token if yours should take its place.`
      : `The token for ${host} has been removed in the meantime, so nothing was replaced. Check the type and press Add server to store yours.`
    return true
  }
  try {
    // Another tab or a settings page may have stored a token since this page was loaded.
    if (!await readStatus()) { field = 'retry'; return }
    if (changed()) return
    try {
      // One can still be stored between that answer and this request. The hub then refuses, instead of
      // overwriting a token nobody was asked about.
      await api.addGitPat({ kind: kind.value, host, token, expectedId: announced ?? 'none' })
    } catch (e) {
      if (e?.status !== 409) throw e
      if (!await readStatus()) { serverError.value = 'Your stored credentials changed at the same moment, so the token was not stored.'; field = 'retry'; return }
      // The hub also refuses when something else in the stored credentials changed at that moment.
      if (!changed()) serverError.value = `Your stored credentials changed at the same moment, so the token was not stored. Press ${announced ? 'Replace token' : 'Add server'} to try again.`
      return
    }
    added.value = `${announced ? 'Token replaced' : 'Token stored'} for ${host}. The hub has not tried it yet.`
    server.value = { kind: kind.value, host: '', token: '' }
    // The token is stored from here on; a failed refresh must not read as a failed save.
    await readStatus()
  } catch (e) {
    serverError.value = e?.message || 'The token could not be stored.'
  } finally {
    busy.value = false
    await focusField(form, field)
  }
}

// --- Finding the way on a phone ----------------------------------------------------------------
function jump(id) {
  const heading = document.getElementById(`connections-${id}`)
  heading?.scrollIntoView({ block: 'start' })
  heading?.focus({ preventScroll: true })
}
</script>
<template>
  <div class="connections" data-connections>
    <ActionDialog ref="actionDialog" />
    <header><h2 ref="title" tabindex="-1">Connections</h2><p>Everything your agents may use, in one place. This page does not show a stored key again.</p></header>
    <p v-if="!loaded" class="loading" role="status">Loading connections…</p>
    <template v-else>
      <p v-if="failed" class="failed" role="alert" data-connections-failed>
        Some connections could not be loaded. They may still be in place.
        <button type="button" class="soft" :aria-disabled="retrying" @click="retry">{{ retrying ? 'Trying again…' : 'Try again' }}</button>
      </p>
      <nav class="jumps" aria-label="On this page" data-connections-jumps>
        <button v-for="group in groups" :key="group.id" type="button" class="soft" @click="jump(group.id)">{{ group.title }}</button>
      </nav>
      <div class="groups">
        <section v-for="group in groups" :key="group.id" :aria-labelledby="`connections-${group.id}`" :data-connections-group="group.id">
          <div class="head">
            <h3 :id="`connections-${group.id}`" tabindex="-1">{{ group.title }}</h3>
            <!-- Always here: when no chat app is set up, no row leads to these settings. -->
            <button v-if="group.id === 'messages'" type="button" class="link" data-notification-settings @click="$emit('open', 'notifications')">Notification settings</button>
          </div>
          <p>{{ group.text }}</p>
          <ul>
            <li v-for="row in group.rows" :key="row.id" :data-connection="row.id" :data-state="row.state">
              <span class="tile" aria-hidden="true">{{ row.state === 'problem' ? '!' : row.name.charAt(0).toUpperCase() }}</span>
              <div class="what">
                <b>{{ row.name }}</b>
                <span class="state">{{ row.text }}</span>
                <span v-if="rowError.id === row.id" class="err" role="alert">{{ rowError.text }}</span>
              </div>
              <a v-if="linkOf(row)" class="act soft" :href="linkOf(row)" target="_blank" rel="noopener" :aria-label="`${row.action}: ${row.name} (opens the documentation)`">{{ row.action }}</a>
              <button v-else-if="row.action" type="button" class="act" :class="['Connect', 'Sign in again', 'Confirm'].includes(row.action) ? 'strong' : 'soft'"
                :aria-label="`${row.action}: ${row.label || row.name}`" @click="press(row)">{{ row.action }}</button>
            </li>
          </ul>
          <form v-if="group.id === 'code'" class="server" aria-labelledby="another-server" data-add-server @submit.prevent="addServer">
            <h4 id="another-server">Another Git server</h4>
            <div class="fields">
              <label>Type
                <select v-model="kind" :disabled="busy || !!replaces" :aria-describedby="replaces ? 'server-replaces' : null" data-server-kind>
                  <option value="gitlab">GitLab</option><option value="github">GitHub</option><option value="forgejo">Forgejo</option>
                </select>
              </label>
              <label>Server
                <input v-model="server.host" type="text" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="git.example.com" :disabled="busy" :aria-describedby="describedBy" data-server-host />
              </label>
              <label class="wide">Access token
                <input v-model="server.token" type="password" autocomplete="off" placeholder="Paste token" :disabled="busy" :aria-describedby="replaces ? 'server-replaces' : null" data-server-token />
              </label>
            </div>
            <div v-if="!tokensKnown" class="hint" data-server-unknown>
              <p id="server-unknown" role="status">Your stored tokens could not be loaded. Until they are, a new token could replace one without warning, so nothing can be added.</p>
              <button type="button" class="act soft" data-server-retry :aria-disabled="retrying" @click="retryStatus">{{ retrying ? 'Trying again…' : 'Try again' }}</button>
            </div>
            <!-- The status element stays in the page, so that a change in it is read out. -->
            <div class="hint" role="status"><p v-if="replaces" id="server-replaces" data-server-replaces>A {{ kindName[replaces.kind] || 'Git' }} token for {{ replaces.host }} is stored. The new one replaces it and the type stays the same.</p></div>
            <button v-if="replaces" type="button" class="link" data-server-label @click="$emit('open', 'credentials')">Add it with a label instead, to keep both or use another type</button>
            <p v-if="serverError" id="server-error" class="err" role="alert" data-server-error>{{ serverError }}</p>
            <p class="done" role="status" data-server-added>{{ added }}</p>
            <div class="row">
              <button type="button" class="link" data-ssh-instead @click="$emit('open', 'credentials')">Use an SSH key instead</button>
              <button type="submit" class="primary" :disabled="busy || !tokensKnown">{{ busy ? 'Storing…' : replaces ? 'Replace token' : 'Add server' }}</button>
            </div>
          </form>
        </section>
      </div>
    </template>
  </div>
</template>
<style scoped>
/* The settings body around it scrolls. */
.connections { min-width: 0; --settings-bottom: 48px; }
header { margin-bottom: 26px; }
h2 { margin: 0; font-size: 22px; }
header p { max-width: 600px; margin: 8px 0 0; color: var(--muted); }
.groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(400px, 100%), 1fr)); gap: 40px 48px; max-width: 1180px; }
h3 { margin: 0; font-size: 18px; }
.head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0 16px; }
.head .link { min-height: 40px; }
.jumps { display: none; }
/* Headings take the focus after a jump or a retry. A keyboard user has to see where it went. */
h2:focus, h3:focus { outline: none; }
h2:focus-visible, h3:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
section > p { margin: 4px 0 12px; color: var(--muted); }
ul { list-style: none; margin: 0; padding: 0; }
li { display: flex; align-items: center; gap: 14px; padding: 12px 0; border-top: 1px solid var(--border); }
.tile { flex: none; display: grid; place-items: center; width: 44px; height: 44px; border-radius: 12px; background: var(--panel-2); color: var(--muted); font-size: 18px; font-weight: 700; }
[data-state="on"] .tile { background: var(--accent); color: var(--on-accent); }
[data-state="problem"] .tile { background: transparent; border: 2px solid var(--danger); color: var(--danger); }
.what { flex: 1; min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
.what b { font-weight: 600; font-size: 16px; }
.state { color: var(--muted); }
/* A server's description can be a page long; the row only has to say which one it is. */
.what b, [data-connection^="mcp-"] .state { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
[data-state="problem"] .state, .err { color: var(--danger); }
.act { flex: none; display: inline-flex; align-items: center; min-height: 40px; padding: 8px 16px; border: 0; border-radius: var(--radius); font-size: 15px; font-weight: 600; }
.soft { min-height: 40px; border: 0; background: var(--panel-2); color: var(--text); font-size: 15px; }
.soft:hover { background: var(--soft); color: var(--text); }
.strong, .strong:hover { background: var(--strong); color: var(--bg); }
.strong:hover { opacity: .88; }
a.act:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.server { margin-top: 12px; padding: 18px; border-radius: 16px; background: var(--panel-2); }
h4 { margin: 0 0 12px; font-size: 16px; font-family: var(--ui); letter-spacing: 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr)); gap: 12px; }
.fields .wide { grid-column: 1 / -1; }
.server label { margin: 0; color: var(--muted); font-size: 14px; }
.server input, .server select { min-height: 44px; margin-top: 6px; font-size: 16px; }
.server > p { margin: 12px 0 0; }
.server .done:empty { display: none; }
.hint { color: var(--muted); }
.row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-top: 12px; }
.row .primary { min-height: 44px; padding: 8px 18px; font-size: 15px; }
.link, .link:hover { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-weight: 600; text-align: left; }
.link:hover { text-decoration: underline; }
.row .link, .server > .link { min-height: 44px; }
.hint .act { margin-top: 8px; background: var(--panel); }
.hint p { margin: 0; }
.server > .hint:not(:empty) { margin-top: 12px; }
[aria-disabled="true"] { opacity: .6; cursor: default; }
.failed { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin: 0 0 28px; }
.failed .soft { flex: none; }
.loading { color: var(--muted); }
@media (pointer: coarse), (max-width: 760px) { .act, .soft { min-height: 44px; } .head .link { min-height: 44px; } }
/* One column from here on (style of .groups), so the later groups are off the screen. */
@media (max-width: 760px) {
  .jumps { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 28px; }
  .jumps .soft { padding: 8px 12px; }
}
</style>
