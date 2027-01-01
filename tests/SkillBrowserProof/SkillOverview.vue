<script setup>
import { computed, ref } from 'vue'
import NavIcon from '../../frontend/src/components/NavIcon.vue'
import { LIBRARIES, NOW, SEARCH, SKILLS, inSession, savedBySession as savedHere } from './fixtures.js'
import { plural } from './words.js'
import SkillRow from './SkillRow.vue'
const props = defineProps({ library: { type: String, required: true }, query: { type: String, default: '' }, problem: { type: Boolean, default: false }, session: { type: Object, default: null }, narrow: { type: Boolean, default: false } })
const emit = defineEmits(['open', 'update:library', 'update:query', 'leave-session', 'retry'])
const current = computed(() => LIBRARIES.find(l => l.id === props.library))
const kinds = computed(() => ['Project', 'You', 'Everyone'].map(kind => ({ kind, label: { Project: 'Projects', You: 'Only you', Everyone: 'Everyone' }[kind], items: LIBRARIES.filter(l => l.kind === kind) })))
const own = computed(() => SKILLS.filter(s => s.library === props.library).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
const recent = computed(() => own.value.filter(s => NOW - Date.parse(s.updatedAt) < 7 * 864e5).slice(0, 5))
const byName = computed(() => [...own.value].sort((a, b) => a.name.localeCompare(b.name)))
const hits = computed(() => {
  const q = props.query.trim().toLowerCase()
  if (!q) return null
  if (q === SEARCH.text) return SEARCH.hits.map(name => SKILLS.find(s => s.name === name))
  return own.value.filter(s => q.split(/\s+/).every(w => (s.name + ' ' + s.description).toLowerCase().includes(w)))
})
const available = [...inSession].sort((a, b) => a.name.localeCompare(b.name))
const box = ref(null)
</script>
<template>
  <div class="overview" :class="{ narrow }">
    <header>
      <h2>{{ session ? 'Skills in this session' : 'What your agents know' }}</h2>
      <p class="explain">A skill is a short guide for one kind of task. Agents write them when they have solved something, and read them by themselves the next time. You can add your own.</p>
    </header>
    <p v-if="session" class="from-session"><span>Session “{{ session.title }}”: it can use {{ available.length }} skills and saved {{ savedHere.length }} itself.</span>
      <button type="button" @click="$emit('leave-session')">Show all skills</button></p>
    <div class="body">
      <nav v-if="!session" class="libraries" aria-label="Libraries">
        <div v-for="group in kinds" :key="group.kind"><h3>{{ group.label }}</h3>
          <button v-for="l in group.items" :key="l.id" type="button" :class="{ on: l.id === library }" :aria-current="l.id === library ? 'true' : null" @click="emit('update:library', l.id)"><span>{{ l.name }}</span><small>{{ l.count }}</small></button></div>
      </nav>
      <div class="list">
        <div class="find">
          <label v-if="!session" class="library-select">Library<select :value="library" @change="emit('update:library', $event.target.value)">
            <optgroup v-for="group in kinds" :key="group.kind" :label="group.label"><option v-for="l in group.items" :key="l.id" :value="l.id">{{ l.name }} ({{ l.count }})</option></optgroup></select></label>
          <div class="search"><NavIcon name="search" /><input ref="box" :value="query" type="text" enterkeyhint="search" autocomplete="off" aria-label="Describe what you need" placeholder="Describe what you need, in your own words" data-skill-find @input="emit('update:query', $event.target.value)">
            <button v-if="query" type="button" aria-label="Clear search" @click="emit('update:query', ''); box.focus()">×</button></div>
        </div>
        <div v-if="problem" class="state" role="alert"><strong>The skills could not be loaded.</strong><span>Nothing is lost. Your agents keep the skills they already have.</span><button type="button" @click="emit('retry')">Try again</button></div>
        <template v-else-if="session">
          <section><h3>Saved by this session</h3><div class="card"><SkillRow v-for="s in savedHere" :key="s.id" :skill="s" learned @open="emit('open', $event)" /></div></section>
          <section><h3>Available to it <small>{{ available.length }}, from Web shop, Personal and Organisation</small></h3><div class="card"><SkillRow v-for="s in available" :key="s.id" :skill="s" @open="emit('open', $event)" /></div></section>
        </template>
        <template v-else-if="hits">
          <section v-if="hits.length"><h3>{{ plural(hits.length, 'skill') }} for “{{ query.trim() }}” <small>best match first</small></h3><div class="card"><SkillRow v-for="s in hits" :key="s.id" :skill="s" @open="emit('open', $event)" /></div></section>
          <div v-else class="state"><strong>No skill for “{{ query.trim() }}” in {{ current.name }}.</strong><span>Your agents have not learned this here yet.</span><button type="button">Search all libraries</button></div>
        </template>
        <div v-else-if="!own.length" class="state"><strong>Nothing learned in {{ current.name }} yet.</strong><span>When an agent solves something worth keeping in this project, it saves a skill and it appears here. You can also write down yourself how you want a task done.</span><button type="button" class="primary">Add a skill</button></div>
        <template v-else>
          <p class="who">{{ current.who }}</p>
          <section v-if="recent.length"><h3>Recently learned <small>last 7 days</small></h3><div class="card"><SkillRow v-for="s in recent" :key="s.id" :skill="s" learned @open="emit('open', $event)" /></div></section>
          <section><h3>All {{ own.length }} skills <small>A to Z</small></h3><div class="card"><SkillRow v-for="s in byName" :key="s.id" :skill="s" @open="emit('open', $event)" /></div></section>
        </template>
      </div>
    </div>
  </div>
</template>
<style scoped>
.overview { container-type: inline-size; display: flex; flex-direction: column; gap: 18px; }
h2 { margin: 0; font-size: clamp(28px, 3vw, 38px); }
.narrow h2 { font-size: 20px; }
.explain { max-width: 74ch; margin: 6px 0 0; color: var(--muted); }
.from-session { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 0; padding: 10px 16px; border-radius: var(--radius); background: var(--soft); overflow-wrap: anywhere; }
.body { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 28px; align-items: start; }
.body:not(:has(.libraries)) { grid-template-columns: minmax(0, 1fr); }
.libraries { display: grid; gap: 14px; }
h3 { margin: 0 0 8px; font-family: var(--ui); font-size: 15px; letter-spacing: 0; }
h3 small { margin-left: 6px; color: var(--muted); font-weight: 400; font-size: 13px; }
.libraries h3 { margin: 0 0 4px 12px; color: var(--muted); font-size: 13px; }
.libraries button { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 40px; padding: 6px 12px; border: 0; border-radius: 10px; color: var(--text); font-size: 15px; font-weight: 500; text-align: left; }
.libraries button:hover { background: var(--hover); } .libraries button.on { background: var(--soft); font-weight: 600; }
.libraries small { color: var(--muted); font-size: 13px; }
.list { min-width: 0; display: flex; flex-direction: column; gap: 20px; }
.card { overflow: hidden; }
.find { display: grid; gap: 12px; }
.library-select { display: none; margin: 0; font-size: 14px; }
.library-select select { min-height: 44px; margin-top: 4px; font-size: 16px; }
.search { position: relative; } .search :deep(svg) { position: absolute; left: 14px; top: 13px; color: var(--muted); }
.search input { min-height: 44px; padding: 8px 44px 8px 42px; font-size: 16px; }
.search button { position: absolute; inset: 0 0 0 auto; width: 44px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 20px; }
.who { margin: 0; color: var(--muted); font-size: 14px; }
.state { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 48px 20px; text-align: center; color: var(--muted); }
.state strong { color: var(--strong); font-size: 18px; overflow-wrap: anywhere; } .state span { max-width: 52ch; } .state button { min-height: 44px; }
/* By the width this gets and not the window's: in the files browser it is a column beside the chat. */
@container (max-width: 720px) {
  .body { grid-template-columns: minmax(0, 1fr); gap: 0; } .libraries { display: none; } .library-select { display: block; }
}
@media (pointer: coarse), (max-width: 760px) { .from-session button { min-height: 44px; } }
</style>
