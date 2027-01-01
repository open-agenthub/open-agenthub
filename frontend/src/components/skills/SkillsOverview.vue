<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../../api.js'
import { readableError } from '../../lib/errors.js'
import { counted, libraryWords } from '../../lib/skills.js'
import NavIcon from '../NavIcon.vue'
import SkillRow from './SkillRow.vue'

// What the agents know: "Recently learned" first, then everything, of all libraries or one (docs/skill-browser.md).
const props = defineProps({ session: { type: String, default: null } })
const emit = defineEmits(['open', 'leave-session'])
const openSettings = inject('openSettings', () => {})

const RECENT = 5, PAGE = 50
const libraries = ref(null)
const library = ref('')
const query = ref('')
// What the lists on screen answer: the field is ahead of them while somebody types.
const shown = ref({ library: '', query: '' })
const recent = ref([]), saved = ref([]), list = ref(null)
const loading = ref(true), more = ref(false)
const error = ref(''), moreError = ref('')
const searchField = ref(null), heading = ref(null), root = ref(null)

const names = computed(() => Object.fromEntries((libraries.value?.libraries || []).map(l => [l.key, libraryWords(l).name])))
const groups = computed(() => ['Projects', 'Only you', 'From others'].map(label => ({
  label, items: (libraries.value?.libraries || []).filter(l => libraryWords(l).group === label) })).filter(g => g.items.length))
const current = computed(() => libraryWords((libraries.value?.libraries || []).find(l => l.key === shown.value.library)))
const byMeaning = computed(() => libraries.value?.searchByMeaning)
const counts = computed(() => list.value?.session)
// In one library its name is above the list already.
const where = skill => shown.value.library ? '' : names.value[skill.library] || ''

const filter = () => ({ library: props.session ? '' : library.value, q: query.value.trim(), session: props.session })
let asked = 0
async function load() {
  const mine = ++asked, { library: key, q, session } = filter()
  loading.value = true; error.value = ''; moreError.value = ''; more.value = false
  try {
    const [all, page, first] = await Promise.all([
      api.skillLibraries(),
      api.browseSkills({ library: key, q, session, sort: 'name', limit: PAGE }),
      q ? null : api.browseSkills({ library: key, session, saved: !!session, sort: 'recent', limit: session ? PAGE : RECENT })
    ])
    if (mine !== asked) return
    libraries.value = all
    list.value = page
    // How many of the newest are recent is the hub's answer: the clock of this device can be wrong (#925).
    const fresh = (key ? all.libraries.find(l => l.key === key) : all)?.recent || 0
    recent.value = session || !first ? [] : first.items.slice(0, fresh)
    saved.value = session && first ? first.items : []
    shown.value = { library: key, query: q }
  } catch (e) {
    if (mine === asked) error.value = e.status === 404 && session ? 'This session was deleted, or you can no longer open it.' : readableError(e)
  } finally { if (mine === asked) loading.value = false }
}
async function loadMore() {
  // While another list is loading, the button belongs to the one that is about to go.
  if (loading.value || more.value || list.value?.nextOffset == null) return
  const mine = asked
  more.value = true; moreError.value = ''
  try {
    const page = await api.browseSkills({ library: shown.value.library, q: shown.value.query, session: props.session, sort: 'name', offset: list.value.nextOffset, limit: PAGE })
    if (mine !== asked) return
    // A skill saved between two pages can move onto the next one.
    const known = new Set(list.value.items.map(s => s.id))
    const added = page.items.filter(s => !known.has(s.id))
    list.value = { ...page, items: [...list.value.items, ...added] }
    // On the last page the button is gone, and the focus with it.
    await nextTick()
    if (page.nextOffset == null && added.length && lostFocus()) [...root.value.querySelectorAll('[data-skills-all] .skill-row, [data-skills-hits] .skill-row')].at(-added.length)?.focus()
  } catch (e) { if (mine === asked) moreError.value = readableError(e) }
  finally { if (mine === asked) more.value = false }
}

const lostFocus = () => !document.activeElement || document.activeElement === document.body
// For buttons that go away with what they do. The heading and not the search: on a phone that opens the keyboard.
async function thenHeading(action) { action(); await nextTick(); if (lostFocus()) heading.value?.focus() }

let typing
watch(query, () => { clearTimeout(typing); typing = setTimeout(load, 250) })
watch([library, () => props.session], load)
async function searchAll() { library.value = ''; await nextTick(); heading.value?.focus() }
function clearSearch() { query.value = ''; searchField.value?.focus() }

// Read once, the explanation makes room for the list on a phone.
const SEEN = 'agenthub.skills.explained'
const explained = ref(true)
onMounted(() => {
  let seen = false
  try { seen = localStorage.getItem(SEEN) === '1'; localStorage.setItem(SEEN, '1') } catch { /* Shown each time then. */ }
  explained.value = !seen || !window.matchMedia?.('(max-width: 760px)').matches
  void load()
})
onBeforeUnmount(() => { asked++; clearTimeout(typing) })
defineExpose({ reload: load })
</script>

<template>
  <div ref="root" class="overview" data-skills-overview>
    <header>
      <div class="head">
        <h2 ref="heading" tabindex="-1">{{ session ? 'Skills in this session' : 'What your agents know' }}</h2>
        <button type="button" class="add" data-skills-add @click="openSettings('skills')"><NavIcon name="plus" />Add a skill</button>
      </div>
      <p v-if="explained" class="explain" data-skills-explained>A skill is a short guide for one kind of task. Agents write them when they have solved something, and read them by themselves the next time. You can add your own.</p>
      <button v-else type="button" class="ghost what" @click="thenHeading(() => { explained = true })">What is a skill?</button>
    </header>
    <p v-if="session && counts" class="from-session" data-skills-session><span>Session “{{ counts.title }}”: it can use {{ counted(counts.usable, 'skill') }} and saved {{ counts.saved }} itself.</span>
      <button type="button" @click="thenHeading(() => emit('leave-session'))">Show all skills</button></p>
    <div class="body" :class="{ single: session || !libraries }">
      <nav v-if="!session && libraries" class="libraries" aria-label="Libraries">
        <button type="button" :class="{ on: !library }" :aria-current="!library ? 'true' : null" data-library="" @click="library = ''"><span>All</span><small>{{ libraries.total }}</small></button>
        <div v-for="group in groups" :key="group.label"><h3>{{ group.label }}</h3>
          <button v-for="l in group.items" :key="l.key" type="button" :class="{ on: l.key === library }" :aria-current="l.key === library ? 'true' : null" :data-library="l.key" @click="library = l.key"><span>{{ libraryWords(l).name }}</span><small>{{ l.count }}</small></button></div>
      </nav>
      <div class="list">
        <div class="find">
          <label v-if="!session && libraries" class="library-select"><span class="sr">Library</span><select v-model="library" data-library-select>
            <option value="">All libraries ({{ libraries.total }})</option>
            <optgroup v-for="group in groups" :key="group.label" :label="group.label"><option v-for="l in group.items" :key="l.key" :value="l.key">{{ libraryWords(l).name }} ({{ l.count }})</option></optgroup></select></label>
          <!-- Only a hub with search by meaning understands other words for the same thing. -->
          <div class="search"><NavIcon name="search" /><input ref="searchField" v-model="query" type="text" enterkeyhint="search" autocomplete="off" aria-label="Search skills"
            :placeholder="byMeaning ? 'Describe what you need' : 'Search for words'" data-skills-search @keydown.esc="query && ($event.stopPropagation(), clearSearch())">
            <button v-if="query" type="button" aria-label="Clear search" @click="clearSearch">×</button></div>
        </div>
        <div v-if="error" class="state" role="alert" data-skills-error><strong>The skills could not be loaded.</strong><span>{{ error }}</span><button type="button" @click="thenHeading(load)">Try again</button></div>
        <p v-else-if="!list" class="who" role="status">Loading the skills…</p>
        <div v-else class="results" :class="{ stale: loading }" :aria-busy="loading">
          <template v-if="shown.query">
            <section v-if="list.items.length" data-skills-hits><h3 role="status">{{ counted(list.total, 'skill') }} for “{{ shown.query }}”<template v-if="shown.library"> in {{ current.name }}</template> <small>best match first</small></h3>
              <div class="card"><SkillRow v-for="s in list.items" :key="s.id" :skill="s" :library="where(s)" @open="emit('open', $event)" /></div></section>
            <div v-else class="state" role="status" data-skills-none><strong>No skill for “{{ shown.query }}”{{ shown.library ? ` in ${current.name}` : '' }}.</strong>
              <span>{{ byMeaning ? 'Your agents have not learned this yet.' : 'The search finds the exact words. Try another one.' }}</span>
              <button v-if="shown.library" type="button" data-skills-search-all @click="searchAll">Search all libraries</button></div>
          </template>
          <template v-else>
            <p v-if="shown.library && list.total" class="who">{{ current.who }}</p>
            <section v-if="recent.length" data-skills-recent><h3>Recently learned <small>last 7 days</small></h3><div class="card"><SkillRow v-for="s in recent" :key="s.id" :skill="s" :library="where(s)" learned @open="emit('open', $event)" /></div></section>
            <section v-if="saved.length" data-skills-saved><h3>Saved by this session</h3><div class="card"><SkillRow v-for="s in saved" :key="s.id" :skill="s" :library="where(s)" learned @open="emit('open', $event)" /></div></section>
            <section v-if="list.items.length" data-skills-all><h3>{{ session ? 'Available to it' : `All ${counted(list.total, 'skill')}` }} <small>A to Z</small></h3><div class="card"><SkillRow v-for="s in list.items" :key="s.id" :skill="s" :library="where(s)" @open="emit('open', $event)" /></div></section>
            <div v-else class="state" data-skills-empty><strong>{{ shown.library ? `Nothing learned in ${current.name} yet.` : session ? 'This session has no skills yet.' : 'Nothing learned yet.' }}</strong>
              <span>When an agent solves something worth keeping, it saves a skill and it appears here. You can also write down yourself how you want a task done.</span></div>
          </template>
          <p v-if="moreError" class="err" role="alert">{{ moreError }}</p>
          <button v-if="list.nextOffset != null" type="button" class="more" :disabled="more || loading" data-skills-more @click="loadMore">{{ more ? 'Loading…' : `Show more (${list.total - list.items.length} left)` }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overview { container-type: inline-size; display: flex; flex-direction: column; gap: 18px; }
.head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; }
h2 { margin: 0; font-size: clamp(24px, 3vw, 38px); outline: none; }
.add { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; font-size: 15px; }
.explain { max-width: 74ch; margin: 6px 0 0; color: var(--muted); }
.what { min-height: 24px; margin-left: -8px; font-size: 14px; }
.from-session { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 0; padding: 10px 16px; border-radius: var(--radius); background: var(--soft); overflow-wrap: anywhere; }
.body { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 28px; align-items: start; }
.body.single { grid-template-columns: minmax(0, 1fr); }
.libraries { display: grid; gap: 14px; }
h3 { margin: 0 0 8px; font-family: var(--ui); font-size: 15px; letter-spacing: 0; overflow-wrap: anywhere; }
h3 small { margin-left: 6px; color: var(--muted); font-weight: 400; font-size: 13px; }
.libraries h3 { margin: 0 0 4px 12px; color: var(--muted); font-size: 13px; }
.libraries button { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 40px; padding: 6px 12px; border: 0; border-radius: 10px; color: var(--text); font-size: 15px; font-weight: 500; text-align: left; overflow-wrap: anywhere; }
.libraries button:hover { background: var(--hover); }
.libraries button.on { background: var(--soft); font-weight: 600; }
.libraries small { flex: none; color: var(--muted); font-size: 13px; }
.list, .results { min-width: 0; display: flex; flex-direction: column; gap: 20px; }
.results { transition: opacity .15s; }
.results.stale { opacity: .6; }
.card { overflow: hidden; }
.find { display: grid; gap: 10px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.library-select { display: none; margin: 0; }
.library-select select { min-height: 44px; font-size: 16px; }
.search { position: relative; }
.search :deep(svg) { position: absolute; left: 14px; top: 13px; color: var(--muted); }
.search input { min-height: 44px; padding: 8px 44px 8px 42px; font-size: 16px; }
.search button { position: absolute; inset: 0 0 0 auto; width: 44px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 20px; }
.who { margin: 0; color: var(--muted); font-size: 14px; }
.state { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 48px 20px; text-align: center; color: var(--muted); }
.state strong { color: var(--strong); font-size: 18px; overflow-wrap: anywhere; }
.state span { max-width: 52ch; overflow-wrap: anywhere; }
.state button, .more { min-height: 44px; }
.more { align-self: center; }
.err { margin: 0; color: var(--danger); font-size: 14px; }
@container (max-width: 720px) {
  .body { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .libraries { display: none; }
  .library-select { display: block; }
}
@media (max-width: 760px) { .overview { gap: 12px; } h2 { font-size: 20px; } .head { gap: 8px; } .add { padding-inline: 10px; gap: 6px; } .list, .results { gap: 14px; } }
@media (pointer: coarse), (max-width: 760px) { .from-session button, .what { min-height: 44px; } }
</style>
