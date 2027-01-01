<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../../api.js'
import { readableError } from '../../lib/errors.js'
import { renderMarkdown } from '../../lib/markdown.js'
import { renderMermaidBlocks } from '../../lib/mermaid.js'
import { ago, counted, guideText, savedByWords, skillTitle, versionChanges } from '../../lib/skills.js'

// One skill for its whole life: the page makes a new reader for another one.
const props = defineProps({
  id: { type: String, required: true },
  // A function and not an event: a restore may end after the person has left, and then an event is dropped.
  restored: { type: Function, default: () => {} }
})
const emit = defineEmits(['back'])
const openSettings = inject('openSettings', () => {})

const GONE = 'This skill was deleted, or you can no longer open it.'
const skill = ref(null), versions = ref([]), error = ref('')
const tab = ref('read')
const path = ref('SKILL.md')
const heading = ref(null), text = ref(null)
let asked = 0
/** True when what is on screen is what the hub has now. */
async function load() {
  const mine = ++asked
  error.value = ''
  try {
    const [full, history] = await Promise.all([api.skill(props.id), api.skillVersions(props.id)])
    if (mine !== asked) return
    contents = new Map([[full.version, full]])
    skill.value = full
    versions.value = history
    if (!files.value.some(f => f.path === path.value)) path.value = 'SKILL.md'
    await pick(full.version)
    return mine === asked
  } catch (e) { if (mine === asked) error.value = e.status === 404 ? GONE : readableError(e) }
}
async function open() { await load(); await nextTick(); heading.value?.focus() }
onMounted(open)
onBeforeUnmount(() => { asked++; picking++ })

const files = computed(() => skill.value ? [{ path: 'SKILL.md', content: skill.value.content || '' }, ...(skill.value.files || [])] : [])
const file = computed(() => files.value.find(f => f.path === path.value) || files.value[0])
const isGuide = computed(() => file.value?.path === 'SKILL.md')
// Foreign text. This is the renderer of the transcripts: it escapes first, so nothing in a skill becomes markup.
const html = computed(() => file.value && /\.md$/i.test(file.value.path) ? renderMarkdown(isGuide.value ? guideText(file.value.content) : file.value.content) : null)
watch([html, tab], () => nextTick(() => { if (text.value) void renderMermaidBlocks(text.value) }))
// Of the text on screen: the list is a second request, and somebody may have saved in between.
const newest = computed(() => versions.value.find(v => v.version === skill.value?.version))

// --- what changed ---
const picked = ref(0), against = ref(0)
const changes = ref(null), changesError = ref('')
// Each row is an element; a replaced file of the largest size would be tens of thousands of them.
const ROWS = 1000
const drawn = ref(ROWS)
const entry = computed(() => versions.value.find(v => v.version === picked.value))
const earlier = computed(() => versions.value.filter(v => v.version < picked.value))
// Replaced with every load, so that an answer asked for before it goes into a map nobody reads any more.
let contents = new Map()
let picking = 0
async function content(version) {
  const kept = contents
  if (!kept.has(version)) kept.set(version, await api.skillVersion(props.id, version))
  return kept.get(version)
}
async function pick(version, other = 0) {
  const mine = ++picking
  picked.value = version
  against.value = other || earlier.value[0]?.version || 0
  changes.value = null; changesError.value = ''; drawn.value = ROWS; asking.value = false
  if (tab.value !== 'changes' || !against.value) return
  try {
    const [before, after] = await Promise.all([content(against.value), content(version)])
    if (mine === picking) changes.value = versionChanges(before, after)
  } catch (e) { if (mine === picking) changesError.value = e.status === 404 ? 'One of the two versions can no longer be read.' : readableError(e) }
}
function show(name) { tab.value = name; if (name === 'changes' && !changes.value) void pick(picked.value, against.value) }
function moreRows() { drawn.value += ROWS; if (drawn.value >= total.value) void focusOn('.changes') }
const total = computed(() => (changes.value || []).reduce((sum, c) => sum + c.rows.length, 0))
const visible = computed(() => {
  let left = drawn.value
  return (changes.value || []).map(c => { const rows = c.rows.slice(0, Math.max(0, left)); left -= rows.length; return { ...c, rows } })
})

// --- bringing a version back ---
const asking = ref(false), restoring = ref(false), restoreError = ref(''), restoreDone = ref('')
const reader = ref(null)
// The button that was pressed goes away each time; without this the keyboard starts at the top of the page again.
async function focusOn(selector) { await nextTick(); reader.value?.querySelector(selector)?.focus() }
function ask() { asking.value = true; restoreError.value = ''; restoreDone.value = ''; return focusOn('[data-skill-restore-no]') }
function keep() { asking.value = false; return focusOn('[data-skill-restore]') }
async function restore() {
  const version = picked.value
  let loaded = true
  restoring.value = true; restoreError.value = ''
  try {
    // The number is in this answer. What is loaded after it can be newer, or fail to load.
    const { version: made } = await api.restoreSkillVersion(props.id, version)
    restoreDone.value = `Version ${version} was restored as version ${made}.`
    props.restored()
    loaded = await load()
  } catch (e) {
    if (e.status >= 400 && e.status < 500) {
      restoreError.value = `Version ${version} was not restored. ${e.status === 404 ? GONE : readableError(e)}`
      restoring.value = false
      return focusOn('[data-skill-restore-no]')
    }
    // No answer, or a broken one: the hub may have done it all the same.
    restoreError.value = `It is not known whether version ${version} was restored. Look at the list of versions before you try again.`
    props.restored()
    loaded = await load()
  }
  restoring.value = false
  await focusOn(loaded ? '.versions .on' : '[data-skill-error] button')
}
</script>

<template>
  <article ref="reader" class="reader" data-skill-reader>
    <button type="button" class="back" data-skill-back @click="emit('back')"><span aria-hidden="true">‹</span> All skills</button>
    <!-- Above everything a click or a load replaces. The first one stays in the page, so that its text is read out. -->
    <p class="done" :class="{ none: !restoreDone }" role="status" data-skill-restore-done>{{ restoreDone }}</p>
    <p v-if="restoreError" class="err failed" role="alert" data-skill-restore-error>{{ restoreError }}</p>
    <div v-if="error" class="state" role="alert" data-skill-error><strong>This skill could not be opened.</strong><span>{{ error }}</span><button type="button" @click="open">Try again</button></div>
    <p v-else-if="!skill" class="meta" role="status">Loading the skill…</p>
    <template v-else>
      <header>
        <h2 ref="heading" tabindex="-1">{{ skillTitle(skill.name) }}</h2>
        <p v-if="skill.description" class="good-for">{{ skill.description }}</p>
        <p class="meta"><template v-if="newest">{{ skill.version === 1 ? 'Learned' : 'Improved' }} {{ ago(newest.createdAt) }} by {{ savedByWords(newest.savedBy) }} · </template>agents call it <code data-skill-name>{{ skill.name }}</code><template v-if="!skill.mine"> · shared by {{ skill.owner }}</template></p>
      </header>
      <div class="bar">
        <div class="tabs" role="group" aria-label="Show">
          <button type="button" :class="{ on: tab === 'read' }" :aria-pressed="tab === 'read'" data-skill-read @click="show('read')">Read</button>
          <button type="button" :class="{ on: tab === 'changes' }" :aria-pressed="tab === 'changes'" data-skill-changes @click="show('changes')">What changed <small>{{ counted(versions.length, 'version') }}</small></button>
        </div>
        <button v-if="skill.mine" type="button" class="ghost edit" data-skill-settings @click="openSettings('skills', skill.id)">Edit<span> in Settings</span></button>
      </div>
      <div v-if="tab === 'read'" class="split" :class="{ alone: files.length === 1 }">
        <nav v-if="files.length > 1" class="rail" aria-label="Files of this skill">
          <button v-for="f in files" :key="f.path" type="button" :class="{ on: f.path === file.path }" :aria-current="f.path === file.path ? 'true' : null" :data-skill-file="f.path" @click="path = f.path"><template v-if="f.path === 'SKILL.md'">Guide <small>SKILL.md</small></template><template v-else>{{ f.path }}</template></button>
        </nav>
        <div class="paper card">
          <div v-if="html !== null" ref="text" class="md" data-skill-text v-html="html"></div>
          <pre v-else tabindex="0" :aria-label="file.path" data-skill-text>{{ file.content }}</pre>
        </div>
      </div>
      <div v-else class="split">
        <ol class="rail versions" aria-label="Versions">
          <li v-for="v in versions" :key="v.version"><button type="button" :class="{ on: v.version === picked }" :aria-current="v.version === picked ? 'true' : null" :data-skill-version="v.version" :disabled="restoring" @click="pick(v.version)">
            <strong>Version {{ v.version }}<small v-if="v.version === skill.version">in use</small></strong><span>{{ ago(v.createdAt) }} by {{ savedByWords(v.savedBy) }}</span></button></li>
        </ol>
        <div class="changes" tabindex="-1">
          <div class="why">
            <div class="which"><strong>Version {{ picked }}</strong>
              <label v-if="earlier.length">compared with <select :value="against" :disabled="restoring" data-skill-against @change="pick(picked, Number($event.target.value))"><option v-for="v in earlier" :key="v.version" :value="v.version">version {{ v.version }}</option></select></label>
              <button v-if="skill.mine && picked !== skill.version && !asking" type="button" data-skill-restore @click="ask">Restore this version</button></div>
            <p data-skill-why>{{ entry?.comment ? `Why: ${entry.comment}` : 'No reason was written down.' }}</p>
            <div v-if="asking" class="ask" role="group" aria-label="Restore this version?" data-skill-restore-ask @keydown.esc="restoring || keep()">
              <p>Text and files of version {{ picked }} become the newest version. Your agents use it from then on, and nothing is lost.</p>
              <span><button type="button" :disabled="restoring" data-skill-restore-no @click="keep">Cancel</button>
                <button type="button" class="primary" :disabled="restoring" data-skill-restore-yes @click="restore">{{ restoring ? 'Restoring…' : 'Restore' }}</button></span>
            </div>
          </div>
          <p v-if="!earlier.length" class="why">There is no earlier version to compare it with.</p>
          <p v-else-if="changesError" class="why err" role="alert">{{ changesError }}</p>
          <p v-else-if="!changes" class="why" role="status">Comparing…</p>
          <p v-else-if="!changes.length" class="why">The text and the files are the same.</p>
          <section v-for="c in visible" :key="c.path" class="file" data-skill-change>
            <h3><span>{{ c.path === 'SKILL.md' ? 'Guide' : c.path }}<small v-if="c.state">{{ c.state }}</small></span><small>{{ c.count }}</small></h3>
            <pre v-if="c.rows.length" tabindex="0" :aria-label="`Changes in ${c.path}`"><code><span v-for="(row, i) in c.rows" :key="i" class="line" :class="row.kind"><span class="number" aria-hidden="true">{{ row.number }}</span><span class="mark">{{ row.mark }}</span><span class="text">{{ row.text }}</span></span></code></pre>
          </section>
          <button v-if="total > drawn" type="button" class="more" data-skill-more-rows @click="moreRows">Show more lines ({{ total - drawn }} left)</button>
        </div>
      </div>
    </template>
  </article>
</template>

<style scoped>
.reader { container-type: inline-size; display: flex; flex-direction: column; gap: 14px; }
.back { align-self: flex-start; min-height: 40px; margin-left: -12px; padding: 0 12px; border: 0; color: var(--accent); font-size: 15px; }
.back span { font-size: 20px; }
h2 { margin: 0; font-size: 28px; overflow-wrap: anywhere; outline: none; }
.good-for { max-width: 74ch; margin: 8px 0 0; font-size: 16px; overflow-wrap: anywhere; }
.meta { margin: 6px 0 0; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.meta code { font: 12px var(--mono); }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
.tabs { display: flex; gap: 6px; }
.tabs button { min-height: 40px; border-color: transparent; border-radius: 999px; color: var(--muted); font-size: 15px; }
.tabs button.on { background: var(--soft); color: var(--text); }
.edit { position: relative; min-width: 44px; min-height: 40px; font-size: 14px; }
small { margin-left: 6px; color: var(--muted); font-size: 13px; font-weight: 400; }
.split { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 20px; align-items: start; }
.split.alone { grid-template-columns: minmax(0, 1fr); }
.rail { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.rail button { display: block; width: 100%; min-height: 44px; padding: 6px 12px; border: 0; border-radius: 10px; color: var(--text); font-size: 14px; font-weight: 500; text-align: left; overflow-wrap: anywhere; }
.rail button:hover { background: var(--hover); }
.rail button.on { background: var(--soft); }
.versions span { display: block; margin-top: 2px; color: var(--muted); font-size: 13px; font-weight: 400; }
.paper { min-width: 0; padding: 22px 26px; }
.paper pre { margin: 0; overflow-x: auto; font: 13px/1.65 var(--mono); }
.md { max-width: 74ch; font-size: 15px; }
.md :deep(:is(h3, h4)) { margin-top: 18px; font-size: 17px; }
.md :deep(> :first-child) { margin-top: 0; }
.changes { outline: none; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.why { margin: 0; padding: 12px 16px; border-radius: var(--radius); background: var(--panel-2); overflow-wrap: anywhere; }
.why p { margin: 4px 0 0; }
.err { color: var(--danger); }
.done { margin: 0; padding: 10px 16px; border-radius: var(--radius); background: var(--soft); }
.done.none { position: absolute; padding: 0; }
.failed { margin: 0; padding: 10px 16px; border-radius: var(--radius); background: var(--danger-surface); overflow-wrap: anywhere; }
.which { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.which label { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 15px; color: var(--text); }
.which select { width: auto; min-height: 36px; padding-block: 4px; }
.which > button { margin-left: auto; min-height: 36px; }
.ask { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border-2); }
.ask span { display: flex; gap: 8px; margin-top: 10px; }
.file { overflow: hidden; border-radius: 16px; background: var(--panel-2); }
.file h3 { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; margin: 0; padding: 12px 16px; font-family: var(--ui); font-size: 15px; letter-spacing: 0; overflow-wrap: anywhere; }
.file pre { margin: 0; padding: 0 0 10px; font: 13px/1.65 var(--mono); }
.file code { display: block; font: inherit; }
/* A guide is prose: its lines wrap, where the Changes pane scrolls code sideways. */
.line { display: grid; grid-template-columns: 40px 24px minmax(0, 1fr); padding-right: 12px; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
.number { color: var(--muted); text-align: right; user-select: none; }
.mark { text-align: center; }
.addition { color: var(--diff-add-fg); background: var(--diff-add-bg); }
.deletion { color: var(--diff-del-fg); background: var(--diff-del-bg); }
.hunk { color: var(--muted); }
.more { justify-self: center; min-height: 44px; }
.state { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 48px 20px; text-align: center; color: var(--muted); }
.state strong { color: var(--strong); font-size: 18px; }
.state button { min-height: 44px; }
@container (max-width: 720px) {
  .split { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .paper { padding: 16px; }
  /* Side by side and scrolling: one below the other, seven versions pushed the text off a phone. */
  .rail { display: flex; overflow-x: auto; gap: 6px; padding-bottom: 6px; }
  .rail > button { flex: none; width: auto; max-width: 240px; }
  .versions li { flex: 0 0 210px; }
  .versions button { height: 100%; vertical-align: top; border: 1px solid var(--border-2); }
}
@media (max-width: 480px) { .edit span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); } }
@media (pointer: coarse), (max-width: 760px) { .back, .tabs button, .edit, .which select, .which > button, .ask button { min-height: 44px; } h2 { font-size: 24px; } }
</style>
