<script setup>
import { browserZone } from '../lib/schedule.js'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { api, config } from '../api.js'
import { filterAgentOptions } from '../lib/agent.js'
import { readableError } from '../lib/errors.js'
import {
  BILLING_TEXT, DEMOS, DEMO_AGENTS, EXAMPLE_RESULT, LARGE_TEAM, PATHS, SUGGESTED_PATH, PROMPTS, SCHEDULED_CADENCE, SCHEDULED_PROMPTS, SCHEDULED_TITLES, SMALL_TEAM, STEPS, TEMPLATES, TOKEN_GUIDE_URL,
  RUN_COST_TEXT, demoAccountOptions, demoPayload, demoStatus, markDone, pathProgress, scheduleSummary, signInStatus
} from '../lib/onboarding.js'
import GlossaryTerm from './GlossaryTerm.vue'
import GuideScheduleNote from './GuideScheduleNote.vue'
import TeamChart from './TeamChart.vue'

// The getting-started guide (#692, docs/onboarding-guide.md). It only explains and links: every
// setting it mentions is changed on its own settings page, and the only thing it starts itself is
// a demo session, after the person confirmed it.
const props = defineProps({
  state: { type: Object, required: true },
  // Where to resume: { path, step } — kept by the app while the person is on a page the guide sent them to.
  resume: { type: Object, default: null },
  sessions: { type: Array, default: () => [] }
})
const emit = defineEmits(['update', 'close', 'settings', 'new', 'open-session', 'demo-started', 'step', 'home'])

const path = ref(props.resume?.path || null)
const index = ref(props.resume?.step ? Math.max(0, (STEPS[props.resume.path] || []).indexOf(props.resume.step)) : 0)
const steps = computed(() => path.value ? STEPS[path.value] : ['goal'])
const step = computed(() => steps.value[index.value] || 'goal')
const isLast = computed(() => index.value === steps.value.length - 1)
const heading = ref(null)

const credentialStatus = ref({})
const accounts = ref({})
const allowedAgents = ref(DEMO_AGENTS)
const gitProviders = ref([])
const defaultAutoApprove = ref(false)
const loaded = ref(false)
onMounted(async () => {
  const [status, allowed, providers, list, defaults] = await Promise.allSettled([
    api.getCredentialStatus(), api.getAllowedAgents(), config.gitEnabled ? api.gitProviders() : Promise.resolve([]),
    api.listProviderAccounts(), api.sessionDefaults()
  ])
  if (status.status === 'fulfilled') credentialStatus.value = status.value || {}
  if (allowed.status === 'fulfilled') allowedAgents.value = filterAgentOptions(allowed.value?.agents).map(o => o.value).filter(a => DEMO_AGENTS.includes(a))
  if (providers.status === 'fulfilled') gitProviders.value = providers.value || []
  if (list.status === 'fulfilled') accounts.value = list.value || {}
  if (defaults.status === 'fulfilled') defaultAutoApprove.value = defaults.value?.autoApprove === true
  loaded.value = true
})
const signIn = computed(() => signInStatus(credentialStatus.value))
const gitConnected = computed(() => gitProviders.value.some(p => p.connected) || (credentialStatus.value.gitPats || []).length > 0)
const relays = computed(() => [
  config.telegramEnabled && 'Telegram', config.slackEnabled && 'Slack', config.signalEnabled && 'Signal'
].filter(Boolean))

watch([path, index], async () => {
  emit('step', { path: path.value, step: step.value })
  confirming.value = null
  await nextTick(); heading.value?.focus()
})
onMounted(async () => { emit('step', { path: path.value, step: step.value }); await nextTick(); heading.value?.focus() })

function save(next) { emit('update', next) }
function choose(key) {
  path.value = key
  index.value = 1
  save({ ...markDone(props.state, 'goal'), path: key })
}
function next() {
  const done = markDone(props.state, `${path.value}:${step.value}`)
  if (isLast.value) { save({ ...done, completedAt: new Date().toISOString() }); emit('close'); return }
  save(done)
  index.value++
}
function back() {
  if (index.value <= 1) { path.value = null; index.value = 0; return }
  index.value--
}
function toGoals() { path.value = null; index.value = 0 }
function skip() {
  save({ ...props.state, dismissedAt: new Date().toISOString() })
  emit('close')
}
function progress(p) { return pathProgress(props.state, p) }
// Escape undoes the innermost thing: an open demo confirmation first. It skips the guide only on
// the first screen; deeper in, a stray Escape must not throw away the step the person is on.
function onKey(event) {
  if (event.key !== 'Escape') return
  if (confirming.value) { event.preventDefault(); cancelConfirm(); return }
  if (step.value === 'goal') { event.preventDefault(); skip() }
}

const copied = ref('')
async function copy(key, text) {
  try { await navigator.clipboard.writeText(text); copied.value = key }
  catch { copied.value = `${key}:failed` }
}

// The demos.
const kind = computed(() => step.value === 'browser-demo' ? 'browser' : 'assistant')
const demoOptions = computed(() => demoAccountOptions({ status: credentialStatus.value, accounts: accounts.value, allowed: allowedAgents.value }))
const choice = ref('')
const chosen = computed(() => demoOptions.value.find(o => o.key === choice.value) || demoOptions.value[0] || null)
const autoApprove = ref(false)
const confirming = ref(null)
const confirmBox = ref(null)
const demoButton = ref(null)
const starting = ref(false)
const demoError = ref('')
const liveDemos = computed(() => props.state.demoSessionIds.filter(id => props.sessions.some(s => s.id === id)))
function demoFor(k) {
  return props.sessions.find(s => liveDemos.value.includes(s.id) && s.title === DEMOS[k].title) || null
}
const runningDemo = computed(() => demoFor(kind.value))
const runningStatus = computed(() => runningDemo.value
  ? demoStatus(kind.value, runningDemo.value, { answered: props.state.done.includes('assistant:answered') }) : null)
async function openConfirm() {
  confirming.value = kind.value
  choice.value = chosen.value?.key || ''
  autoApprove.value = defaultAutoApprove.value
  await nextTick(); confirmBox.value?.focus()
}
async function cancelConfirm() {
  confirming.value = null
  await nextTick(); demoButton.value?.focus()
}
async function startDemo() {
  if (!chosen.value) return
  starting.value = true
  demoError.value = ''
  try {
    const session = await api.createSession(demoPayload(kind.value, chosen.value, autoApprove.value))
    const ids = [...props.state.demoSessionIds.filter(id => id !== session.id), session.id].slice(-8)
    save(markDone({ ...props.state, demoSessionIds: ids }, `${kind.value}:${DEMOS[kind.value].step}`))
    confirming.value = null
    emit('demo-started', { id: session.id, kind: kind.value, path: path.value, step: step.value })
  } catch (e) {
    demoError.value = `The demo could not be started: ${readableError(e)}`
  } finally { starting.value = false }
}
const removing = ref(false)
async function removeDemos() {
  removing.value = true
  const failed = []
  for (const id of liveDemos.value) { try { await api.deleteSession(id) } catch { failed.push(id) } }
  save({ ...props.state, demoSessionIds: failed })
  removing.value = false
}
const showLarge = ref(false)
function startTask(prompt, mode = 'Interactive', title = '') { emit('new', { prompt, mode, ...(title ? { title } : {}), path: path.value, step: step.value }) }
// "Make it regular" hands over the cadence its advice and task text name (weekly for the browser,
// weekdays for the assistant), not New session's default.
const pathSchedule = computed(() => SCHEDULED_CADENCE[path.value] ? scheduleSummary(SCHEDULED_CADENCE[path.value]) : null)
function startScheduled() {
  const s = pathSchedule.value
  emit('new', { prompt: SCHEDULED_PROMPTS[path.value], mode: 'Scheduled', title: SCHEDULED_TITLES[path.value],
    schedule: s.cron, scheduleHint: s.line, path: path.value, step: step.value })
}
const approveDefault = computed(() => loaded.value ? defaultAutoApprove.value : null)

// Ready-made tasks (#700). The toggle only preselects Scheduled mode and the time in New session;
// the person still sees and can change both before anything starts.
const weekday = ref({})
const weekdays = scheduleSummary()
const zone = browserZone()
function startTemplate(t) {
  const scheduled = !!weekday.value[t.key]
  emit('new', { prompt: t.prompt, title: t.title, mode: scheduled ? 'Scheduled' : 'Interactive', schedule: scheduled ? weekdays.cron : '',
    ...(scheduled ? { scheduleHint: weekdays.line } : {}), path: null, step: 'goal', done: `template:${t.key}` })
}
// A scheduled run has nobody to sign in, so it needs a saved plan login or API key; without one
// the backend fails the session at once ("Subscription credential is not stored", seen on the rig).
const hasStoredCredential = computed(() => Object.values(signIn.value).some(a => a.subscription || a.apiKey))
function templateStarted(key) { return props.state.done.includes(`template:${key}`) }
</script>
<template>
  <section class="guide" aria-labelledby="guide-heading" data-onboarding-guide @keydown="onKey">
    <header class="guide-head">
      <div class="guide-title">
        <span class="eyebrow">Getting started</span>
        <span v-if="path" class="progress" :aria-label="`Step ${index + 1} of ${steps.length}`">
          <span v-for="(s, i) in steps" :key="s" class="dot" :class="{ on: i <= index }" aria-hidden="true"></span>
          <span class="count">{{ index + 1 }} / {{ steps.length }}</span>
        </span>
      </div>
      <button type="button" class="ghost skip" data-guide-skip @click="skip">Skip guide</button>
    </header>

    <div class="guide-body">
      <!-- 0 · Goal -->
      <template v-if="step === 'goal'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">What would you like to get done first?</h2>
        <ul class="paths">
          <li v-for="p in PATHS" :key="p.key">
            <button type="button" class="path card" :data-guide-path="p.key" @click="choose(p.key)">
              <span class="path-icon" aria-hidden="true">{{ p.icon }}</span>
              <strong>{{ p.title }}</strong>
              <span>{{ p.text }}</span>
              <span v-if="p.key === SUGGESTED_PATH" class="pill chip suggested" data-guide-suggested>Suggested</span>
              <span v-if="progress(p.key)" class="pill chip" :class="progress(p.key)" data-guide-progress>{{ progress(p.key) === 'done' ? 'Done' : 'Viewed' }}</span>
            </button>
          </li>
        </ul>
        <p class="hint"><GlossaryTerm term="agent">Agents</GlossaryTerm> are AI tools such as Claude Code and Codex. They run on this AgentHub server and use <strong>your own</strong> AI account. Not sure? Start with the suggested one.</p>

        <section class="templates" aria-labelledby="guide-templates">
          <h3 id="guide-templates">Or start from a ready-made task</h3>
          <p class="small">Pick your job, replace the parts in [brackets] and start it. {{ RUN_COST_TEXT }}</p>
          <ul class="template-list">
            <li v-for="t in TEMPLATES" :key="t.key" class="card template" :data-guide-template="t.key">
              <span class="job">{{ t.job }}</span>
              <h4>{{ t.title }}</h4>
              <p class="small">{{ t.result }}</p>
              <details class="more">
                <summary>Preview the task</summary>
                <pre tabindex="0" :aria-label="`Task: ${t.title}`" data-guide-template-prompt>{{ t.prompt }}</pre>
              </details>
              <label class="choice toggle"><input v-model="weekday[t.key]" type="checkbox" :data-guide-template-weekday="t.key">
                <span>{{ weekdays.label }} <small>· {{ zone }}</small></span></label>
              <div v-if="weekday[t.key]" data-guide-template-schedule-note>
                <GuideScheduleNote :auto-approve="approveDefault" />
                <p v-if="loaded && !hasStoredCredential" class="small warn-text" data-guide-template-needs-login>No saved sign-in or API key found for you. A scheduled run cannot sign in by itself: run the task once by hand first and sign in there — the sign-in is saved for later runs.</p>
              </div>
              <div class="actions template-actions">
                <button type="button" :data-guide-template-start="t.key" @click="startTemplate(t)">Edit this task</button>
                <span v-if="templateStarted(t.key)" class="pill chip done" data-guide-template-started>Started</span>
              </div>
            </li>
          </ul>
        </section>
        <aside class="answer card" aria-labelledby="guide-answer" data-guide-answer>
          <h3 id="guide-answer">Where to find my answer tomorrow</h3>
          <p>Your <GlossaryTerm term="session">session</GlossaryTerm> is in the sidebar and under <strong>All sessions</strong>, with the task’s title — open it to read the answer. If the agent has a question for you, it is in your <GlossaryTerm term="needs-you">Inbox</GlossaryTerm>.</p>
          <p data-guide-answer-search>Can’t see it? Use the search button next to <strong>New task</strong> and type the title. <strong>All sessions</strong> lists every one.</p>
          <div class="actions"><button type="button" data-guide-answer-home @click="emit('home')">Open Inbox</button></div>
        </aside>
      </template>

      <!-- Shared · Sign in -->
      <template v-else-if="step === 'signin'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Connect your AI account</h2>
        <p class="lead-text">Choose one account. You’ll sign in when your first <GlossaryTerm term="session">session</GlossaryTerm> opens.</p>
        <p class="small">A ChatGPT plan signs in the Codex agent — it is not the ChatGPT app.</p>
        <p v-if="loaded && !allowedAgents.length" class="done-note warn-note" data-guide-no-agents>Neither Claude nor Codex is enabled on this AgentHub. Ask your administrator which agents you can use.</p>
        <div class="cards">
          <article v-for="agent in allowedAgents" :key="agent" class="card info" :data-guide-signin="agent">
            <h3>{{ agent === 'Claude' ? 'Claude' : 'Codex (OpenAI)' }}
              <span class="pill status" :class="{ ok: signIn[agent].subscription || signIn[agent].apiKey }">
                {{ signIn[agent].subscription ? 'Signed in' : signIn[agent].apiKey ? 'API key stored' : loaded ? 'Not yet' : '…' }}</span></h3>
            <p><strong>With a plan</strong> ({{ agent === 'Claude' ? 'Pro, Max or Team' : 'ChatGPT Plus, Pro or Team' }}):
              {{ agent === 'Claude' ? 'open the sign-in page, sign in and paste the code you get.' : 'open the link and enter the one-time code shown there.' }}</p>
            <p><strong>With an API key</strong> (pay per use):
              <button type="button" class="link" data-guide-open-credentials @click="emit('settings', 'credentials')">add it under Settings → Credentials</button></p>
            <figure class="preview">
              <figcaption>What you’ll see in the session</figcaption>
              <div class="preview-card" aria-hidden="true">
                <strong>Sign in to {{ agent === 'Claude' ? 'Claude Code' : 'Codex' }}</strong>
                <span>1. {{ agent === 'Claude' ? 'Open the sign-in page and sign in.' : 'Open this link in your browser and sign in to your account.' }}</span>
                <span v-if="agent === 'Claude'">2. Paste the code here.</span>
                <span v-else>2. Enter this one-time code there: ABCD-1234</span>
              </div>
            </figure>
          </article>
        </div>
        <details class="more">
          <summary>More about sign-in</summary>
          <p>A sign-in is saved as an account and used again by later sessions. You can keep several accounts — for example a personal and a team plan — under Settings → Credentials → Provider logins. Your administrator may also provide a shared key.</p>
        </details>
      </template>

      <!-- Build · git -->
      <template v-else-if="step === 'git'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Connect where your code lives</h2>
        <p class="lead-text">A repository is the folder with your app’s code, kept on a service such as GitHub, GitLab or Forgejo.</p>
        <p v-if="gitConnected" class="done-note" data-guide-git-done>✓ A git account is already connected. You can go on.</p>
        <template v-else-if="config.gitEnabled">
          <p>Connect GitHub, GitLab or Forgejo once, so agents can read your repository and propose changes.</p>
          <div class="actions">
            <button type="button" class="primary" data-guide-connect-git @click="emit('settings', 'account')">Connect GitHub, GitLab or Forgejo</button>
          </div>
        </template>
        <template v-else>
          <p>Your administrator has not connected GitHub, GitLab or Forgejo to AgentHub. You can ask them to, or add a personal access token yourself.</p>
          <div class="actions">
            <button type="button" data-guide-open-credentials @click="emit('settings', 'credentials')">Add a token under Credentials</button>
            <a class="link-out" :href="TOKEN_GUIDE_URL" target="_blank" rel="noopener" data-guide-token-guide>How to create a token ↗</a>
          </div>
        </template>
        <p class="hint">No code yet? <button type="button" class="link" data-guide-other-goal @click="toGoals">Choose another goal</button> — the work assistant needs no repository.</p>
      </template>

      <!-- Build · how a session starts -->
      <template v-else-if="step === 'session'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">How you give an agent a task</h2>
        <ol class="cards three">
          <li class="card info"><h3>1 · Task</h3><p>Describe what you want in plain language.</p></li>
          <li class="card info"><h3>2 · Repository</h3><p>Pick the folder with your app’s code.</p></li>
          <li class="card info"><h3>3 · Agent</h3><p>Choose Claude or Codex — the one you signed in with.</p></li>
        </ol>
        <p class="hint">The <strong>Changes</strong> view shows what the agent changed, so you can review it. It does not hold changes back: if the agent should ask before it saves or publishes anything, say so in the task.</p>
      </template>

      <!-- Browser · demo / Assistant · demo -->
      <template v-else-if="step === 'browser-demo' || step === 'assistant-demo'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">{{ kind === 'browser' ? 'See it live' : 'Your AI assistant — even when your laptop is closed' }}</h2>
        <template v-if="kind === 'browser' && !config.browserEnabled">
          <p class="lead-text" data-guide-no-browser>The built-in browser is not switched on for this AgentHub, so there is no live demo here. Your administrator can enable it.</p>
          <p>With it, an agent opens pages in its own browser while you watch — for example: open three shops, note the price of the same product, and put them in a table with links.</p>
        </template>
        <template v-else>
          <p class="lead-text" v-if="kind === 'browser'">Start a short demo: an <GlossaryTerm term="agent">agent</GlossaryTerm> opens example.com in its own browser and tells you what it sees. You can watch and click into the browser.</p>
          <template v-else>
            <p class="lead-text">It runs on this AgentHub server with your own AI account — as long as the server runs, it can keep working.</p>
            <p>Start a demo assistant: it introduces itself and asks you one question. The question appears in your <GlossaryTerm term="needs-you"><strong>Inbox</strong></GlossaryTerm>.</p>
          </template>
          <div v-if="runningDemo" class="done-note" :class="runningStatus.tone" role="status" data-guide-demo-running>
            <span>{{ runningStatus.text }}</span>
            <button type="button" class="link" data-guide-open-demo @click="emit('open-session', { id: runningDemo.id, kind, path, step })">Open the demo</button></div>
          <div v-else-if="confirming === kind" ref="confirmBox" class="confirm card" role="group" tabindex="-1" aria-labelledby="guide-demo-confirm" data-guide-demo-confirm>
            <p id="guide-demo-confirm"><strong>The demo uses your AI account.</strong> {{ chosen ? BILLING_TEXT[chosen.billing] : '' }} It deletes itself two hours after its last activity.</p>
            <fieldset v-if="demoOptions.length > 1" class="choices">
              <legend>Run it with</legend>
              <label v-for="o in demoOptions" :key="o.key" class="choice"><input v-model="choice" type="radio" name="guide-demo-account" :value="o.key" data-guide-demo-account>
                <span>{{ o.label }} <small>· {{ o.billing === 'key' ? 'pay per use' : 'plan' }}</small></span></label>
            </fieldset>
            <p v-else-if="chosen" class="small" data-guide-demo-account-one>Runs with {{ chosen.label }} · {{ chosen.billing === 'key' ? 'pay per use' : 'plan' }}</p>
            <label class="choice toggle"><input v-model="autoApprove" type="checkbox" data-guide-demo-auto-approve>
              <span>Let the demo act without asking <small>· {{ defaultAutoApprove ? 'on by default here' : 'off by default here' }}; off means it asks you before each step</small></span></label>
            <div class="actions">
              <button type="button" class="primary" :disabled="starting || !chosen" data-guide-demo-start @click="startDemo">{{ starting ? 'Starting…' : 'Start demo' }}</button>
              <button type="button" :disabled="starting" data-guide-demo-cancel @click="cancelConfirm">Cancel</button>
            </div>
          </div>
          <div v-else class="actions demo-actions">
            <button ref="demoButton" type="button" class="primary" :disabled="!loaded || !demoOptions.length" :data-guide-demo="kind" @click="openConfirm">Start the demo</button>
          </div>
          <p v-if="loaded && !demoOptions.length" class="small">The demo needs Claude or Codex, and neither is enabled here.</p>
          <p v-if="demoError" class="err" role="alert">{{ demoError }}</p>
        </template>
      </template>

      <!-- Browser · what it can do -->
      <template v-else-if="step === 'browser-can'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">What an agent can do in the browser</h2>
        <ul class="bullets">
          <li>Read and compare web pages</li>
          <li>Fill in forms</li>
          <li>Collect data into a table or a file (you find it under Files)</li>
          <li>Hand over to you for a login or a security code, then carry on</li>
        </ul>
      </template>

      <!-- Assistant · reach it -->
      <template v-else-if="step === 'reach'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Answer from anywhere</h2>
        <p class="lead-text">When an agent needs a decision, it asks you in your <GlossaryTerm term="needs-you"><strong>Inbox</strong></GlossaryTerm>. You can also answer from your phone.</p>
        <div class="actions">
          <button v-if="relays.length" type="button" class="primary" data-guide-open-notifications @click="emit('settings', 'notifications')">Connect {{ relays.join(' or ') }}</button>
          <button type="button" :class="{ primary: !relays.length }" data-guide-open-home @click="emit('home')">Open Inbox</button>
        </div>
        <p v-if="relays.length" class="small">A session appears in the chat once it asks you something.</p>
        <p v-else class="small" data-guide-no-relays>Chat apps such as Telegram or Slack are not set up here; your administrator can enable them. Until then, open AgentHub in your phone’s browser.</p>
      </template>

      <!-- Browser, Assistant · schedule -->
      <template v-else-if="step === 'schedule'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Make it regular</h2>
        <p class="lead-text">Give a task a schedule and it runs on its own and reports back — this one {{ pathSchedule.localDays }} at {{ pathSchedule.localTime }}.</p>
        <div class="prompt-box">
          <pre tabindex="0" aria-label="Example scheduled task" data-guide-scheduled-prompt>{{ SCHEDULED_PROMPTS[path] }}</pre>
        </div>
        <p v-if="path === 'browser'" class="small" data-guide-routine-browser>A scheduled run has a browser only if you allow it when you save the routine. It works without you and starts signed out every time.</p>
        <p class="small">{{ RUN_COST_TEXT }} Look at the cost after the first runs under Usage &amp; cost.</p>
        <GuideScheduleNote :summary="pathSchedule" :zone="zone" :auto-approve="approveDefault" />
        <p v-if="loaded && !hasStoredCredential" class="small warn-text" data-guide-schedule-needs-login>No saved sign-in or API key found for you. A scheduled run cannot sign in by itself: start your first task by hand and sign in there — the sign-in is saved for later runs.</p>
        <div class="actions">
          <button type="button" class="primary" data-guide-scheduled-task @click="startScheduled">Give an agent a scheduled task</button>
        </div>
        <aside class="answer card" aria-labelledby="guide-answer" data-guide-answer>
          <h3 id="guide-answer">Where to find my answer tomorrow</h3>
          <p>Under <strong>Routines</strong>: the task is listed with its title — open it to read the latest run.</p>
          <p data-guide-answer-search>Can’t see it? Use the search button next to <strong>New task</strong> and type the title. <strong>All sessions</strong> lists every one.</p>
          <!-- The Inbox lists no routines. -->
          <div class="actions"><button type="button" data-guide-answer-routines @click="emit('home', 'routines')">Open Routines</button></div>
        </aside>
      </template>

      <!-- Every path · first outcome -->
      <template v-else-if="step === 'outcome'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Your first real task</h2>
        <p class="lead-text">Open it, replace the parts in [brackets], and start it.</p>
        <div class="prompt-box">
          <pre tabindex="0" aria-label="Example task" data-guide-prompt>{{ PROMPTS[path] }}</pre>
          <div class="actions">
            <button type="button" class="primary" data-guide-use-prompt @click="startTask(PROMPTS[path])">Edit this task</button>
            <button type="button" data-guide-continue @click="next">Continue without starting</button>
            <button type="button" class="link" data-guide-copy @click="copy(path, PROMPTS[path])">{{ copied === path ? 'Copied ✓' : 'Copy' }}</button>
          </div>
          <p v-if="copied === `${path}:failed`" class="err" role="alert">Could not copy. Select the text and copy it.</p>
        </div>
        <p v-if="path === 'build'" class="hint">Pick your repository under Developer settings in the form before you start.</p>
        <figure v-if="path === 'assistant'" class="example card" data-guide-example-result>
          <figcaption><strong>What you get back</strong> <span class="pill muted-pill">example</span></figcaption>
          <div class="example-scroll" tabindex="0" role="region" aria-label="Example result: one row of the comparison">
            <table>
              <thead><tr><th v-for="c in EXAMPLE_RESULT.columns" :key="c" scope="col">{{ c }}</th></tr></thead>
              <tbody><tr><td v-for="(v, i) in EXAMPLE_RESULT.row" :key="i" :data-label="EXAMPLE_RESULT.columns[i]">{{ v }}</td></tr></tbody>
            </table>
          </div>
          <p class="small">… one row per option, then a recommendation with its reasons.</p>
        </figure>
      </template>

      <!-- Every path · projects and teams -->
      <template v-else-if="step === 'team'">
        <h2 id="guide-heading" ref="heading" tabindex="-1">Later: a team of agents</h2>
        <p class="lead-text">Start with one agent. When you want more: a <GlossaryTerm term="project"><strong>project</strong></GlossaryTerm> bundles related sessions, and its agents can work together as a team — they send each other messages and ask you in the Inbox.</p>
        <figure class="team card">
          <figcaption><strong>Example: prepare a well-reasoned product decision</strong> <span class="pill muted-pill">example roles</span></figcaption>
          <TeamChart :team="SMALL_TEAM" label="Example team: a lead with a research agent and a reviewer" />
        </figure>
        <div class="prompt-box">
          <p>Copy the lead’s instructions, replace <strong>[question]</strong>, and paste them into a new session inside a project. The lead asks you first how many helpers it may start (none, one or two). Every helper uses your AI account, so costs add up.</p>
          <div class="actions">
            <button type="button" class="primary" data-guide-copy-team @click="copy('team', PROMPTS.team)">{{ copied === 'team' ? 'Copied ✓' : 'Copy the lead’s instructions' }}</button>
          </div>
          <p v-if="copied === 'team:failed'" class="err" role="alert">Could not copy. Open the full text below, select it and copy it.</p>
          <details class="more">
            <summary data-guide-team-full>Show the full instructions</summary>
            <pre tabindex="0" aria-label="Instructions for the team lead" data-guide-team-prompt>{{ PROMPTS.team }}</pre>
          </details>
        </div>
        <button type="button" class="link" :aria-expanded="showLarge ? 'true' : 'false'" data-guide-large-team @click="showLarge = !showLarge">{{ showLarge ? 'Hide' : 'Show' }} how far it can go</button>
        <figure v-if="showLarge" class="team card">
          <figcaption><strong>Illustration: a larger team</strong> <span class="pill muted-pill">example, not a promise</span></figcaption>
          <TeamChart :team="LARGE_TEAM" label="Illustration: a lead with four team leads and their workers" />
          <p class="small">Grow a team step by step and check the results and costs along the way.</p>
        </figure>
        <p class="small">Sessions in a project are not shared with other people automatically. Sharing a project with colleagues is part of the <span class="pill ee">Enterprise</span> edition.</p>
        <div v-if="liveDemos.length" class="done-note">
          <span>{{ liveDemos.length === 1 ? 'One demo session is' : `${liveDemos.length} demo sessions are` }} still there.</span>
          <button type="button" :disabled="removing" data-guide-remove-demos @click="removeDemos">{{ removing ? 'Removing…' : 'Remove demo sessions' }}</button>
        </div>
      </template>
    </div>

    <footer v-if="path" class="guide-foot">
      <button type="button" data-guide-back @click="back">← Back</button>
      <button type="button" class="primary" data-guide-next @click="next">{{ isLast ? 'Done' : 'Next →' }}</button>
    </footer>
  </section>
</template>
<style scoped>
.guide { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
/* A solid header: on a phone the body scrolls beneath it and must not show through. */
.guide-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 18px 28px 10px; background: var(--bg); border-bottom: 1px solid var(--border); }
.guide-title { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; min-width: 0; }
.eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--section-label); }
.progress { display: inline-flex; align-items: center; gap: 5px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted-3); opacity: .45; }
.dot.on { background: var(--accent); opacity: 1; }
.count { font-family: var(--mono); font-size: 12px; color: var(--muted-2); margin-left: 6px; }
.skip { min-height: 32px; white-space: nowrap; flex-shrink: 0; }
.guide-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 28px 24px; max-width: 980px; width: 100%; box-sizing: border-box; }
h2 { font-size: 26px; margin: 6px 0 12px; outline: none; }
h3 { font-size: 15px; margin: 0 0 8px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
p { line-height: 1.5; margin: 0 0 10px; }
.lead-text { font-size: 15px; color: var(--text); max-width: 64ch; }
.hint, .small { color: var(--muted-2); font-size: 13px; }
.paths { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; margin: 8px 0 16px; }
.paths li { display: flex; }
.path { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 18px; text-align: left; font-weight: 400; color: var(--text); min-height: 150px; }
.path:hover { border-color: var(--accent); background: var(--panel); }
.path strong { font-size: 16px; color: var(--strong); }
.path span { color: var(--muted); font-size: 13px; line-height: 1.45; }
.path-icon { font-family: var(--mono); font-size: 18px; color: var(--accent) !important; }
.path .chip { margin-top: auto; font-size: 11px; }
.chip.done { color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.chip.suggested { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.path .chip.suggested { margin-top: 0; }
.chip.viewed { color: var(--muted); background: var(--badge); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin: 0 0 14px; padding: 0; list-style: none; }
.info { padding: 16px 18px; }
.info p { font-size: 13px; color: var(--muted); }
.info p strong { color: var(--text); }
.status { background: var(--badge); color: var(--muted); font-size: 11px; }
.status.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.preview { margin: 6px 0 0; }
.preview figcaption { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--section-label); margin-bottom: 4px; }
/* A still picture of the session's sign-in card: no filled buttons, so nobody tries to press it. */
.preview-card { display: flex; flex-direction: column; gap: 3px; padding: 10px 12px; border: 1px dashed var(--border-3); border-radius: var(--radius); font-size: 12px; color: var(--muted); background: var(--panel-2); }
.preview-card strong { color: var(--strong); }
.link { border: none; background: none; padding: 0; color: var(--accent); font-weight: 600; font-size: inherit; text-align: left; min-height: 24px; }
.link:hover { background: none; color: var(--accent-2); text-decoration: underline; }
.link-out { display: inline-flex; align-items: center; min-height: 34px; font-weight: 600; }
.more { margin-top: 4px; color: var(--muted); font-size: 13px; }
.more summary { cursor: pointer; color: var(--text); font-weight: 600; min-height: 24px; display: list-item; }
.more p, .more pre { margin-top: 8px; }
.done-note { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 14px; margin: 0 0 12px; border-radius: var(--radius); background: var(--panel-2); color: var(--text); }
.done-note.ok { background: color-mix(in srgb, var(--ok) 10%, transparent); }
.done-note.warn, .warn-note { background: color-mix(in srgb, var(--warn) 12%, transparent); }
.done-note.error { background: color-mix(in srgb, var(--danger) 10%, transparent); }
.confirm { padding: 14px 16px; margin: 0 0 12px; max-width: 64ch; outline: none; }
.confirm:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.choices { border: none; padding: 0; margin: 0 0 10px; }
.choices legend { font-size: 13px; font-weight: 600; margin-bottom: 4px; padding: 0; }
.choice { display: flex; align-items: flex-start; gap: 10px; padding: 6px 0; font-size: 13px; cursor: pointer; min-height: 24px; }
/* Global form styles make inputs full width; a radio or checkbox here sits beside its label. */
.choice input { width: auto; flex: 0 0 auto; margin: 2px 0 0; accent-color: var(--accent); }
.choice > span { flex: 1; min-width: 0; }
.choice small { color: var(--muted-2); }
.toggle { margin-bottom: 10px; }
.actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.demo-actions { margin: 4px 0 14px; }
.err { color: var(--danger); }
.bullets { margin: 0 0 12px; padding-left: 22px; line-height: 1.8; font-size: 15px; }
.prompt-box { margin: 0 0 14px; max-width: 760px; }
.prompt-box pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 10px; padding: 12px 14px; background: var(--input); border: 1px solid var(--border-2); border-radius: var(--radius); font: 13px/1.55 var(--mono); color: var(--code-text); user-select: all; }
.prompt-box pre:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.team { padding: 14px 16px; margin: 0 0 14px; max-width: 900px; }
.team figcaption { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; font-size: 14px; }
.muted-pill { background: var(--badge); color: var(--muted); }
.ee { background: color-mix(in srgb, var(--sched) 16%, transparent); color: var(--sched); }
.templates { margin: 22px 0 16px; }
.templates h3 { font-size: 17px; margin-bottom: 4px; }
/* Top-aligned: opening one card's preview must not push its neighbour's button down. */
.template-list { list-style: none; padding: 0; margin: 10px 0 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; align-items: start; }
.template { display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; }
.template h4 { margin: 0; font-size: 15px; color: var(--strong); }
.template .small { margin: 0; }
.template pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 8px 0 0; padding: 10px 12px; background: var(--input); border: 1px solid var(--border-2); border-radius: var(--radius); font: 12px/1.55 var(--mono); color: var(--code-text); user-select: all; }
.template pre:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.template .toggle { margin: 0; }
.warn-text { padding: 6px 10px; border-radius: var(--radius); background: color-mix(in srgb, var(--warn) 12%, transparent); color: var(--text); }
.template-actions { padding-top: 4px; }
.job { font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--section-label); }
.example { padding: 14px 16px; margin: 0 0 14px; max-width: 760px; }
.example figcaption { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 14px; }
.example-scroll { overflow-x: auto; }
.example-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.example table { width: 100%; border-collapse: collapse; font-size: 13px; }
.example th, .example td { text-align: left; padding: 6px 10px 6px 0; border-bottom: 1px solid var(--border); vertical-align: top; }
.example th { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--section-label); }
.example p { margin: 8px 0 0; }
.answer { padding: 14px 16px; margin: 0 0 14px; max-width: 760px; }
.answer h3 { font-size: 15px; }
.answer p { font-size: 13px; color: var(--muted); }
.answer p strong { color: var(--text); }
.guide-foot { display: flex; justify-content: space-between; gap: 12px; padding: 12px 28px; border-top: 1px solid var(--border); background: var(--bg); }

@media (max-width: 900px) {
  .paths, .template-list { grid-template-columns: 1fr; }
  .path { min-height: 0; }
}
@media (max-width: 760px) {
  .guide-head { padding: 12px 16px 8px; }
  .guide-body { padding: 10px 16px 16px; }
  .guide-foot { padding: 8px 16px; }
  h2 { font-size: 22px; }
  /* Touch targets on a phone are 44 px (#654). */
  .guide button, .more summary, .choice, .link-out { min-height: 44px; }
  .guide .link { min-width: 44px; }
  .choice { align-items: center; }
  .guide-foot button { flex: 1; }
  /* One row of four columns does not fit a phone: each cell becomes a labelled line instead. */
  .example thead { display: none; }
  .example tr, .example td { display: block; }
  .example td { border: none; padding: 2px 0; }
  .example td::before { content: attr(data-label) ': '; color: var(--muted-2); }
}
</style>
