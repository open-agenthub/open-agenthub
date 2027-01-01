<script setup>
import { ref, computed, onMounted } from 'vue'
import { api, config } from '../api.js'
import { desktopNotifyEnabled, desktopNotifySupported, setDesktopNotify } from '../lib/desktop-notify.js'
import { docsUrl } from '../lib/docs.js'
import { draftFromScope, emptyScopeDraft, scopeFromDraft, scopeSummary } from '../lib/token-scope.js'
import TokenScopeEditor from './TokenScopeEditor.vue'

const emit = defineEmits(['close'])
// section: 'all' (legacy combined view) or 'notifications' | 'tokens' for a single settings tab.
const props = defineProps({
  embedded: { type: Boolean, default: false },
  section: { type: String, default: 'all' }
})
const showSlack = computed(() => ['all', 'notifications'].includes(props.section))
const showTokens = computed(() => ['all', 'tokens'].includes(props.section))

// --- Desktop notifications (browser, per-device) ---
const desktopOn = ref(desktopNotifyEnabled())
const desktopMsg = ref('')

async function toggleDesktop(e) {
  const on = e.target.checked
  desktopMsg.value = ''
  const ok = await setDesktopNotify(on)
  if (!ok) {
    // Unsupported or permission denied — be honest: untick and explain inline.
    await setDesktopNotify(false)
    desktopOn.value = false
    // Reset the element too: the binding value did not change (false → false),
    // so Vue would not patch the user-flipped checkbox back.
    e.target.checked = false
    desktopMsg.value = desktopNotifySupported()
      ? 'Notifications are blocked by the browser — allow them in the site settings.'
      : 'Desktop notifications are not supported by this browser.'
    return
  }
  desktopOn.value = on
}

// --- Slack (per-user) ---
const slackEnabled = computed(() => config.slackEnabled)
const slack = ref({ enabled: true, channelOverride: '', email: null, connected: false })
const slackBusy = ref(false)
// Slack DM ids start with D; anything else names a channel or group that other people read.
const slackChannelIsShared = computed(() => {
  const id = (slack.value.channelOverride || '').trim()
  return id.length > 0 && !/^D/i.test(id)
})
const slackSaved = ref(false)

async function loadSlack() {
  if (!config.slackEnabled) return
  try { slack.value = await api.slackMe() } catch { /* leave defaults */ }
}
async function saveSlack() {
  slackBusy.value = true; slackSaved.value = false
  try {
    await api.setSlackPrefs({ enabled: slack.value.enabled, channelOverride: slack.value.channelOverride || null })
    slackSaved.value = true
    await loadSlack()
  } catch (e) { error.value = String(e.message || e) }
  finally { slackBusy.value = false }
}

// --- Telegram / Signal (per-user) ---
const telegramEnabled = computed(() => config.telegramEnabled)
const signalEnabled = computed(() => config.signalEnabled)
const chat = ref({
  telegram: { configured: false, linked: false, forum: false, enabled: true },
  signal: { configured: false, number: null, verified: false, enabled: true }
})

async function loadChat() {
  if (!config.telegramEnabled && !config.signalEnabled) return
  try {
    chat.value = await api.chatMe()
    signalNumber.value = chat.value.signal.number || ''
  } catch { /* leave defaults */ }
}

// Telegram
const tgBusy = ref(false)
const tgSaved = ref(false)
const tgError = ref('')
// { code, botUsername, deepLink } — shown until the dialog closes or the user unlinks.
const tgLink = ref(null)

async function saveTelegram() {
  tgBusy.value = true; tgSaved.value = false; tgError.value = ''
  try {
    await api.setTelegramPrefs({ enabled: chat.value.telegram.enabled })
    tgSaved.value = true
  } catch (e) { tgError.value = String(e.message || e) }
  finally { tgBusy.value = false }
}

async function generateTelegramCode() {
  tgBusy.value = true; tgError.value = ''
  try { tgLink.value = await api.telegramLinkCode() }
  catch (e) {
    tgError.value = e.status === 503
      ? 'Telegram is not configured on this instance.'
      : String(e.message || e)
  }
  finally { tgBusy.value = false }
}

async function unlinkTelegram() {
  tgBusy.value = true; tgError.value = ''
  try { await api.unlinkTelegram(); tgLink.value = null; await loadChat() }
  catch (e) { tgError.value = String(e.message || e) }
  finally { tgBusy.value = false }
}

// Signal
const signalNumber = ref('')
const signalBusy = ref(false)
const signalMsg = ref('')     // inline feedback below the number field
const signalMsgOk = ref(false)
const signalPending = ref(false) // a verification code was just sent (202)
const signalCode = ref('')
const verifyBusy = ref(false)
const verifyMsg = ref('')
const verifyMsgOk = ref(false)

// The verify field appears once a code is on its way, or when a number is
// saved but not verified yet (e.g. after a reload).
const showSignalVerify = computed(() =>
  signalPending.value || (!!chat.value.signal.number && !chat.value.signal.verified))

async function saveSignal() {
  signalBusy.value = true; signalMsg.value = ''; verifyMsg.value = ''
  try {
    const status = await api.setSignalPrefs({
      enabled: chat.value.signal.enabled,
      number: signalNumber.value.trim() || null
    })
    if (status === 202) {
      signalPending.value = true
      signalMsg.value = 'Verification code sent via Signal — enter it below.'
    } else {
      signalMsg.value = 'Saved ✓'
    }
    signalMsgOk.value = true
    // Refresh in both branches: after a 202 the status line must show the newly
    // persisted (unverified) number, not a stale "verified ✓ (+old)".
    await loadChat()
  } catch (e) {
    signalMsgOk.value = false
    signalMsg.value =
      e.status === 409 ? 'This number is already linked to another account.'
      : e.status === 400 ? 'Please enter a valid number in international format.'
      : e.status === 503 ? 'Signal is not configured on this instance.'
      : String(e.message || e)
  } finally { signalBusy.value = false }
}

async function verifySignalCode() {
  verifyBusy.value = true; verifyMsg.value = ''
  try {
    await api.verifySignal(signalCode.value.trim())
    signalCode.value = ''
    signalPending.value = false
    verifyMsgOk.value = true
    verifyMsg.value = 'verified ✓'
    await loadChat()
  } catch (e) {
    verifyMsgOk.value = false
    verifyMsg.value =
      e.status === 400 ? 'Invalid or expired code.'
      : e.status === 429 ? 'Too many attempts — try again later.'
      : String(e.message || e)
  } finally { verifyBusy.value = false }
}

const tokens = ref([])
const loading = ref(true)
const error = ref('')

const newName = ref('')
const creating = ref(false)
// The full token is available only right after creation; shown once, then discarded.
const freshToken = ref(null)
const copied = ref(false)

const origin = location.origin

// --- Credential restriction (docs/credential-scopes.md) ---
// What the checkboxes offer: the stored provider logins and git tokens. Loaded once with the
// token list; a backend without the listings leaves both empty, and the card then only offers
// the API-key switch.
const scopeAccounts = ref({})
const scopePats = ref([])
const scopeSecrets = ref([])
// Create form: the card is opened by a toggle, so an unrestricted token stays one click.
const restrict = ref(false)
const newScope = ref(emptyScopeDraft())
// Editing an existing token's restriction, one token at a time.
const editingId = ref('')
const editScope = ref(emptyScopeDraft())
const scopeBusy = ref(false)
// Inline two-step delete (no confirm() popup): the first click arms, the second deletes.
const confirmingId = ref('')

async function load() {
  loading.value = true; error.value = ''
  try { tokens.value = await api.listApiTokens() }
  catch (e) { error.value = String(e.message || e) }
  finally { loading.value = false }
}

async function loadScopeSources() {
  if (!showTokens.value) return
  try { scopeAccounts.value = (await api.listProviderAccounts()) || {} } catch { /* older backend */ }
  try { scopePats.value = (await api.getCredentialStatus())?.gitPats || [] } catch { /* older backend */ }
  try { scopeSecrets.value = (await api.listSecrets()) || [] } catch { /* older backend: no secrets */ }
}

onMounted(() => { load(); loadScopeSources(); loadSlack(); loadChat() })

const summaryOf = (t) => scopeSummary(t.allowedCredentials, scopeAccounts.value, scopePats.value, scopeSecrets.value)

async function create() {
  const name = newName.value.trim()
  if (!name) return
  creating.value = true; error.value = ''
  try {
    const res = await api.createApiToken(name, restrict.value ? scopeFromDraft(newScope.value) : null)
    freshToken.value = res.token
    copied.value = false
    newName.value = ''
    restrict.value = false
    newScope.value = emptyScopeDraft()
    await load()
  } catch (e) { error.value = String(e.message || e) }
  finally { creating.value = false }
}

function startEdit(t) {
  editingId.value = t.id
  editScope.value = draftFromScope(t.allowedCredentials, scopeAccounts.value, scopePats.value, scopeSecrets.value)
  confirmingId.value = ''
}

function cancelEdit() { editingId.value = '' }

async function saveScope(t, scope) {
  scopeBusy.value = true; error.value = ''
  try {
    await api.updateApiToken(t.id, scope)
    editingId.value = ''
    await load()
  } catch (e) { error.value = String(e.message || e) }
  finally { scopeBusy.value = false }
}

async function remove(t) {
  if (confirmingId.value !== t.id) { confirmingId.value = t.id; editingId.value = ''; return }
  confirmingId.value = ''
  try { await api.deleteApiToken(t.id); await load() }
  catch (e) { error.value = String(e.message || e) }
}

function keep() { confirmingId.value = '' }

async function copyToken() {
  try { await navigator.clipboard.writeText(freshToken.value); copied.value = true }
  catch { /* clipboard unavailable — user can select manually */ }
}

function fmt(d) {
  if (!d) return '—'
  try { return new Date(d).toLocaleString() } catch { return d }
}

const curlCreate = computed(() =>
  `curl -X POST ${origin}/api/remote/sessions \\\n`
  + `  -H "Authorization: Bearer <token>" \\\n`
  + `  -H "Content-Type: application/json" \\\n`
  + `  -d '{"title":"Remote task","mode":"Autonomous","prompt":"..."}'`)

const curlStatus = computed(() =>
  `curl ${origin}/api/remote/sessions/<id> \\\n`
  + `  -H "Authorization: Bearer <token>"`)

// Cursor / Claude Desktop MCP — local path until the package is published to npm.
const mcpSnippet = computed(() =>
  JSON.stringify({
    mcpServers: {
      agenthub: {
        command: 'node',
        args: ['<path-to-repo>/mcp/agenthub/server.mjs'],
        env: {
          AGENTHUB_URL: origin,
          AGENTHUB_TOKEN: '<token>'
        }
      }
    }
  }, null, 2))
</script>

<template>
  <div :class="embedded ? 'embed' : 'overlay'" @click.self="embedded || $emit('close')">
    <div :class="embedded ? 'embed-inner' : 'modal'">
      <h3 v-if="section === 'notifications'">Notifications</h3>
      <h3 v-else-if="section === 'tokens'">API tokens</h3>
      <h3 v-else>Settings</h3>

      <section v-if="showSlack" class="slack" data-section="desktop">
        <h4>Desktop notifications</h4>
        <p class="note">
          Your browser shows a notification when the tab is in the background — no server-side setup needed.
        </p>
        <label class="check">
          <input type="checkbox" :checked="desktopOn" data-desktop-toggle @change="toggleDesktop" />
          Desktop notifications when a session waits or finishes
        </label>
        <p v-if="desktopMsg" class="err" data-desktop-msg>{{ desktopMsg }}</p>
      </section>

      <section v-if="showSlack && slackEnabled" class="slack">
        <h4>Slack notifications</h4>
        <p class="note">
          When a session waits for your input, you get a Slack thread and can answer from there.
          By default we message you directly, resolved from your account email<span v-if="slack.email"> ({{ slack.email }})</span>.
          <span :class="slack.connected ? 'ok-text' : 'muted'">
            {{ slack.connected ? '✓ connected' : slack.emailProblem === 'unconfirmed' ? 'not connected' : 'not connected — no matching Slack user, set a channel below' }}
          </span>
        </p>
        <p v-if="slack.emailProblem === 'shared'" class="note" data-slack-email-problem>
          <strong>Another AgentHub account has the same email address.</strong>
          So Slack cannot tell who you are, and your replies in Slack are not accepted. You still get the
          messages. Ask your administrator which account should keep the address.
        </p>
        <p v-else-if="slack.emailProblem" class="note" data-slack-email-problem>
          <strong>Your sign-in provider reports your email address as not confirmed.</strong>
          So there are no direct messages, and your replies in Slack are not accepted. Confirm the address
          there, then sign in to AgentHub again. With a channel below you still get the messages.
        </p>
        <label class="check">
          <input type="checkbox" v-model="slack.enabled" /> Send me Slack notifications
        </label>
        <div class="field">
          <label>Channel override (optional — a channel/DM id like C0123ABCD; leave empty to use your DM)</label>
          <input v-model="slack.channelOverride" placeholder="auto (your Slack DM)" :disabled="!slack.enabled" />
          <p v-if="slackChannelIsShared" class="note" data-slack-channel-hint>
            Everyone in this channel can read your session threads. Only you (and Collaborators of a shared
            session) can reply to a session or answer its prompts there; Slack users are recognised by their
            Slack email, which has to match their AgentHub account.
          </p>
        </div>
        <div class="slack-actions">
          <button class="primary" :disabled="slackBusy" @click="saveSlack">{{ slackSaved ? 'Saved ✓' : slackBusy ? 'Saving…' : 'Save' }}</button>
        </div>
      </section>

      <section v-if="showSlack && telegramEnabled" class="slack" data-section="telegram">
        <h4>Telegram notifications
          <a class="docs-link" :href="docsUrl('chat')" target="_blank" rel="noopener">Docs ↗</a>
        </h4>
        <p class="note">
          Link your Telegram account (or a forum group) to get session updates and reply from Telegram.
          <span :class="chat.telegram.linked ? 'ok-text' : 'muted'" data-telegram-status>
            {{ chat.telegram.linked ? (chat.telegram.forum ? 'linked ✓ (forum group)' : 'linked ✓') : 'not linked' }}
          </span>
        </p>
        <label class="check">
          <input type="checkbox" v-model="chat.telegram.enabled" /> Send me Telegram notifications
        </label>
        <div v-if="tgLink" class="field" data-telegram-link>
          <p class="note">
            Open the link, or send /link {{ tgLink.code }} to the bot — in a DM or in your forum group.
            The code expires in 10 minutes.
          </p>
          <div>
            <code data-telegram-code>{{ tgLink.code }}</code>
            <a v-if="tgLink.deepLink" :href="tgLink.deepLink" target="_blank" rel="noopener">Open in Telegram</a>
          </div>
        </div>
        <p v-if="tgError" class="err">{{ tgError }}</p>
        <div class="slack-actions">
          <button v-if="chat.telegram.linked" class="del" :disabled="tgBusy" data-telegram-unlink @click="unlinkTelegram">Unlink</button>
          <button :disabled="tgBusy" data-telegram-generate @click="generateTelegramCode">Generate link code</button>
          <button class="primary" :disabled="tgBusy" data-telegram-save @click="saveTelegram">{{ tgSaved ? 'Saved ✓' : tgBusy ? 'Saving…' : 'Save' }}</button>
        </div>
      </section>

      <section v-if="showSlack && signalEnabled" class="slack" data-section="signal">
        <h4>Signal notifications
          <a class="docs-link" :href="docsUrl('chat')" target="_blank" rel="noopener">Docs ↗</a>
        </h4>
        <p class="note">
          Get session updates on Signal and reply from your phone. Your number is verified with a one-time code.
          <span :class="chat.signal.verified ? 'ok-text' : 'muted'" data-signal-status>
            {{ chat.signal.verified ? `verified ✓ (${chat.signal.number})` : 'not verified' }}
          </span>
        </p>
        <label class="check">
          <input type="checkbox" v-model="chat.signal.enabled" /> Send me Signal notifications
        </label>
        <div class="field">
          <label>Phone number (international format)</label>
          <input v-model="signalNumber" placeholder="+15551234567" data-signal-number />
        </div>
        <p v-if="signalMsg" :class="signalMsgOk ? 'ok-text' : 'err'" data-signal-msg>{{ signalMsg }}</p>
        <div class="slack-actions">
          <button class="primary" :disabled="signalBusy || verifyBusy" data-signal-save @click="saveSignal">{{ signalBusy ? 'Saving…' : 'Save' }}</button>
        </div>
        <template v-if="showSignalVerify">
          <div class="field">
            <label>Verification code (6 digits)</label>
            <input v-model="signalCode" placeholder="123456" maxlength="6" inputmode="numeric" data-signal-code />
          </div>
          <div class="slack-actions">
            <button :disabled="signalBusy || verifyBusy || !signalCode.trim()" data-signal-verify @click="verifySignalCode">{{ verifyBusy ? 'Verifying…' : 'Verify' }}</button>
          </div>
        </template>
        <!-- Outside the verify block: "verified ✓" must stay visible after the block collapses. -->
        <p v-if="verifyMsg" :class="verifyMsgOk ? 'ok-text' : 'err'" data-signal-verify-msg>{{ verifyMsg }}</p>
      </section>

      <p v-if="showSlack && !slackEnabled && !telegramEnabled && !signalEnabled" class="note">No chat integration (Slack, Telegram, Signal) is enabled on this instance.</p>

      <template v-if="showTokens">
      <h4 v-if="section === 'all'">API tokens</h4>
      <p class="note">
        Personal API tokens let you start sessions and query their status from outside the UI.
        A token acts on your behalf. The full value is shown only once at creation — store it safely.
      </p>

      <div class="create">
        <input v-model="newName" placeholder="Token name (e.g. laptop, ci-runner)"
          @keyup.enter="create" :disabled="creating" />
        <button class="primary" :disabled="creating || !newName.trim()" @click="create">
          {{ creating ? 'Creating…' : 'Create token' }}
        </button>
      </div>
      <label class="check restrict">
        <input type="checkbox" v-model="restrict" data-token-restrict :disabled="creating" />
        <span>Restrict to credentials <span class="dim">— limit which logins and git tokens sessions created with this token may use</span></span>
      </label>
      <TokenScopeEditor v-if="restrict" v-model="newScope" :accounts="scopeAccounts" :pats="scopePats" :secrets="scopeSecrets" data-token-create-scope />

      <div v-if="freshToken" class="fresh">
        <p class="fresh-label">New token — copy it now, it will not be shown again:</p>
        <code class="fresh-value">{{ freshToken }}</code>
        <button @click="copyToken">{{ copied ? 'Copied ✓' : 'Copy' }}</button>
      </div>

      <p v-if="error" class="err">{{ error }}</p>

      <div class="list">
        <p v-if="loading" class="muted">Loading…</p>
        <p v-else-if="!tokens.length" class="muted">No tokens yet.</p>
        <div v-for="t in tokens" :key="t.id" class="token-card" :data-token="t.id">
          <div class="token">
            <div class="token-main">
              <span class="token-name">{{ t.name }}</span>
              <code class="token-prefix">{{ t.prefix }}…</code>
              <span class="token-scope" :class="{ restricted: !!t.allowedCredentials }" data-token-scope>{{ summaryOf(t) }}</span>
            </div>
            <div class="token-meta">
              <span>created {{ fmt(t.createdAt) }}</span>
              <span>last used {{ fmt(t.lastUsedAt) }}</span>
            </div>
            <button v-if="editingId !== t.id" data-token-edit-scope @click="startEdit(t)">Restrict</button>
            <button class="del" data-token-delete @click="remove(t)">{{ confirmingId === t.id ? 'Really delete' : 'Delete' }}</button>
            <button v-if="confirmingId === t.id" data-token-keep @click="keep">Keep</button>
          </div>
          <p v-if="confirmingId === t.id" class="muted" data-token-delete-note>Any remote client using this token stops working.</p>
          <div v-if="editingId === t.id" data-token-edit>
            <TokenScopeEditor v-model="editScope" :accounts="scopeAccounts" :pats="scopePats" :secrets="scopeSecrets" />
            <div class="scope-actions">
              <button class="primary" :disabled="scopeBusy" data-token-scope-save @click="saveScope(t, scopeFromDraft(editScope))">Save restriction</button>
              <button v-if="t.allowedCredentials" :disabled="scopeBusy" data-token-scope-lift @click="saveScope(t, null)">Remove restriction</button>
              <button :disabled="scopeBusy" data-token-scope-cancel @click="cancelEdit">Cancel</button>
            </div>
          </div>
        </div>
      </div>

      <details class="help">
        <summary>Using a token from the command line</summary>
        <p class="muted">Start a session:</p>
        <pre data-curl-create>{{ curlCreate }}</pre>
        <p class="muted">Check its status (use the <code>id</code> from the response):</p>
        <pre data-curl-status>{{ curlStatus }}</pre>
        <p class="muted">Or connect Cursor / Claude Desktop via MCP (stdio). Until the package is on npm, point at the repo checkout:</p>
        <pre data-mcp-snippet>{{ mcpSnippet }}</pre>
      </details>
      </template>

      <div class="row">
        <button v-if="!embedded" @click="$emit('close')">Close</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed; inset: 0; background: var(--overlay);
  display: flex; align-items: flex-start; justify-content: center; padding: 24px; overflow-y: auto; z-index: 50;
}
.modal { width: 620px; max-width: 100%; background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 22px; }
.modal h3 { margin: 0 0 6px; }
.note { color: var(--muted); font-size: 12px; line-height: 1.5; margin: 0 0 16px; }
.docs-link { margin-left: 10px; font-size: 11px; font-weight: 400; color: var(--muted-3); }
.docs-link:hover { color: var(--accent); }
.create { display: flex; gap: 10px; margin-bottom: 12px; }
.create input { flex: 1; }
.fresh { background: var(--well); border: 1px solid var(--accent); border-radius: 10px; padding: 12px; margin-bottom: 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.fresh-label { margin: 0; flex-basis: 100%; font-size: 12px; color: var(--accent); }
.fresh-value { font-family: var(--mono); font-size: 12px; word-break: break-all; flex: 1; min-width: 200px; }
.list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.token-card { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
.token { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.token-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.token-name { font-weight: 600; }
.token-prefix { font-family: var(--mono); font-size: 11px; color: var(--muted); }
.token-scope { font-size: 11px; color: var(--faint); }
.token-scope.restricted { color: var(--warn); }
.restrict { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 13px; }
.restrict input { width: auto; }
.dim { color: var(--faint); font-weight: 400; }
.scope-actions { display: flex; gap: 10px; margin-top: -4px; margin-bottom: 4px; }
.token-meta { margin-left: auto; display: flex; flex-direction: column; gap: 2px; text-align: right; font-size: 11px; color: var(--muted); font-family: var(--mono); }
.del { color: var(--danger); border-color: var(--border); }
.del:hover { border-color: var(--danger); }
.help { margin-bottom: 12px; }
.help summary { cursor: pointer; color: var(--muted); font-size: 13px; }
.help pre { background: var(--well); border: 1px solid var(--border); border-radius: 8px; padding: 10px; overflow-x: auto; font-family: var(--mono); font-size: 11px; }
.help .muted { margin: 10px 0 4px; }
.muted { color: var(--muted); font-size: 12px; }
.ok-text { color: var(--ok); font-size: 12px; }
.slack { border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 16px; }
.slack h4, .modal h4 { margin: 0 0 6px; font-size: 14px; }
.slack .field { margin: 10px 0; display: flex; flex-direction: column; gap: 4px; }
.slack .field label { font-size: 12px; color: var(--muted); }
.slack .check { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.slack .check input { width: auto; }
.slack-actions { display: flex; justify-content: flex-end; gap: 10px; }
.slack code { font-family: var(--mono); font-size: 13px; background: var(--well); border: 1px solid var(--border); border-radius: 6px; padding: 2px 8px; margin-right: 10px; }
.row { display: flex; justify-content: flex-end; gap: 10px; margin-top: 8px; }
.err { color: var(--danger); font-family: var(--mono); font-size: 12px; }
</style>
