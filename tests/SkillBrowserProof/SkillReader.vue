<script setup>
import { computed, nextTick, ref } from 'vue'
import { renderMarkdown } from '../../frontend/src/lib/markdown.js'
import { diffCount } from '../../frontend/src/lib/diff-lines.js'
import { LIBRARIES, contentOf, versionsOf } from './fixtures.js'
import { compare } from './diff.js'
import { ago, plural, title, who } from './words.js'
const props = defineProps({ skill: { type: Object, required: true }, changes: { type: Boolean, default: false } })
const emit = defineEmits(['back', 'update:changes'])
const versions = versionsOf(props.skill)
const newest = versions[0].version
const head = contentOf(props.skill, newest)
// The block between the dashes is for the agent; its description already stands above.
const guide = head.content.replace(/^---\n[\s\S]*?\n---\n+/, '').replace(/^# .*\n+/, '')
const files = [{ path: 'SKILL.md', label: 'Guide', content: guide }, ...head.files.map(f => ({ ...f, label: f.path }))]
const file = ref(files[0])
const isText = computed(() => !/\.md$/i.test(file.value.path))
const library = LIBRARIES.find(l => l.id === props.skill.library)
const picked = ref(newest)
const entry = computed(() => versions.find(v => v.version === picked.value))
// The one before, unless the person chose another.
const against = ref(0)
const earlier = computed(() => versions.find(v => v.version === against.value && v.version < picked.value) || versions.find(v => v.version < picked.value))
const detail = ref(null)
async function pick(v) { picked.value = v; against.value = 0; await nextTick(); if (detail.value?.offsetTop > 200) detail.value.scrollIntoView({ block: 'start' }) }
const differences = computed(() => {
  const now = contentOf(props.skill, picked.value), old = earlier.value ? contentOf(props.skill, earlier.value.version) : { content: '', files: [] }
  const all = c => new Map([['SKILL.md', c.content], ...c.files.map(f => [f.path, f.content])])
  const a = all(old), b = all(now)
  return [...new Set([...b.keys(), ...a.keys()])].filter(p => a.get(p) !== b.get(p)).map(path => {
    const rows = compare(a.get(path) ?? '', b.get(path) ?? '').filter(r => !(r.text === '' && r.kind && (!a.has(path) || !b.has(path))))
    return { path, label: path === 'SKILL.md' ? 'Guide' : path, state: !a.has(path) ? 'new file' : !b.has(path) ? 'removed' : '', rows, count: diffCount(rows) }
  })
})
</script>
<template>
  <article class="reader">
    <button type="button" class="back" @click="emit('back')"><span aria-hidden="true">‹</span> All skills</button>
    <header>
      <h2>{{ title(skill.name) }}</h2>
      <p class="good-for">{{ skill.description }}</p>
      <p class="meta">{{ library.name }} · {{ versions.length === 1 ? 'New' : 'Improved' }} {{ ago(versions[0].createdAt) }} by {{ who(versions[0].savedBy) }} · agents call it <code>{{ skill.name }}</code></p>
    </header>
    <div class="tabs" role="group" aria-label="Show">
      <button type="button" :class="{ on: !changes }" :aria-pressed="!changes" @click="emit('update:changes', false)">Read</button>
      <button type="button" :class="{ on: changes }" :aria-pressed="changes" @click="emit('update:changes', true)">What changed <small>{{ plural(versions.length, 'version') }}</small></button>
    </div>
    <div v-if="!changes" class="split">
      <nav aria-label="Files of this skill" class="rail">
        <button v-for="f in files" :key="f.path" type="button" :class="{ on: f.path === file.path }" :aria-current="f.path === file.path ? 'true' : null" @click="file = f"><span>{{ f.label }}</span></button>
      </nav>
      <div class="paper card">
        <pre v-if="isText" tabindex="0" :aria-label="file.path">{{ file.content }}</pre>
        <!-- The renderer transcripts use: it escapes first, so text in a skill cannot become markup. -->
        <div v-else class="md" v-html="renderMarkdown(file.content)"></div>
      </div>
    </div>
    <div v-else class="split">
      <ol class="rail versions" aria-label="Versions">
        <li v-for="v in versions" :key="v.version"><button type="button" :class="{ on: v.version === picked }" :aria-current="v.version === picked ? 'true' : null" @click="pick(v.version)">
          <strong>Version {{ v.version }}<small v-if="v.version === newest">in use</small></strong><span>{{ ago(v.createdAt) }} by {{ who(v.savedBy) }}</span></button></li>
      </ol>
      <div ref="detail" class="changes">
        <div class="why"><div class="which"><strong>Version {{ picked }}{{ earlier ? '' : ', the first one' }}</strong>
          <label v-if="earlier">compared with <select :value="earlier.version" @change="against = Number($event.target.value)"><option v-for="v in versions.filter(v => v.version < picked)" :key="v.version" :value="v.version">version {{ v.version }}</option></select></label></div>
          <p v-if="entry.comment">Why: {{ entry.comment }}</p><p v-else>No reason was written down.</p></div>
        <p v-if="!differences.length" class="why">The text and the files are the same.</p>
        <section v-for="d in differences" :key="d.path" class="file">
          <h3><span>{{ d.label }}<small v-if="d.state">{{ d.state }}</small></span><small>{{ d.count }}</small></h3>
          <pre tabindex="0" :aria-label="`Changes in ${d.label}`"><code><span v-for="(row, i) in d.rows" :key="i" class="line" :class="row.kind"><span class="number" aria-hidden="true">{{ row.number }}</span><span class="mark">{{ row.mark }}</span><span class="text">{{ row.text }}</span></span></code></pre>
        </section>
      </div>
    </div>
  </article>
</template>
<style scoped>
.reader { container-type: inline-size; display: flex; flex-direction: column; gap: 16px; }
.back { align-self: flex-start; min-height: 40px; margin-left: -12px; padding: 0 12px; border: 0; color: var(--accent); font-size: 15px; }
.back span { font-size: 20px; }
h2 { margin: 0; font-size: 28px; overflow-wrap: anywhere; } .good-for { max-width: 74ch; margin: 8px 0 0; font-size: 16px; } .meta { margin: 6px 0 0; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; } .meta code { font: 12px var(--mono); }
.tabs { display: flex; gap: 6px; } .tabs button { min-height: 40px; border-color: transparent; border-radius: 999px; color: var(--muted); font-size: 15px; } .tabs button.on { background: var(--soft); color: var(--text); } small { margin-left: 6px; color: var(--muted); font-size: 13px; font-weight: 400; }
.split { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 20px; align-items: start; }
.rail { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.rail button { display: grid; gap: 2px; width: 100%; min-height: 44px; align-content: center; padding: 6px 12px; border: 0; border-radius: 10px; color: var(--text); font-size: 14px; font-weight: 500; text-align: left; overflow-wrap: anywhere; }
.rail button:hover { background: var(--hover); } .rail button.on { background: var(--soft); } .versions span { color: var(--muted); font-size: 13px; font-weight: 400; }
.paper { min-width: 0; padding: 22px 26px; } .paper pre { margin: 0; overflow-x: auto; font: 13px/1.65 var(--mono); } .md { max-width: 74ch; font-size: 15px; } .md :deep(h4) { margin-top: 18px; font-size: 17px; }
.changes { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; scroll-margin-top: 12px; } .why { margin: 0; padding: 12px 16px; border-radius: var(--radius); background: var(--sheet, var(--panel-2)); overflow-wrap: anywhere; } .why p { margin: 4px 0 0; }
.which { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; } .which label { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 15px; color: var(--text); } .which select { width: auto; min-height: 36px; padding-block: 4px; }
.file { overflow: hidden; border-radius: 16px; background: var(--sheet, var(--panel-2)); } .file h3 { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; margin: 0; padding: 12px 16px; font-family: var(--ui); font-size: 15px; letter-spacing: 0; overflow-wrap: anywhere; }
.file pre { margin: 0; padding: 0 0 10px; font: 13px/1.65 var(--mono); } .file code { display: block; font: inherit; }
/* A guide is prose: its lines wrap, where the Changes pane scrolls code sideways. */
.line { display: grid; grid-template-columns: 40px 24px minmax(0, 1fr); padding-right: 12px; } .text { white-space: pre-wrap; overflow-wrap: anywhere; } .number { color: var(--muted); text-align: right; user-select: none; } .mark { text-align: center; }
.addition { color: var(--diff-add-fg); background: var(--diff-add-bg); } .deletion { color: var(--diff-del-fg); background: var(--diff-del-bg); } .hunk { color: var(--muted); }
@container (max-width: 720px) {
  .split { grid-template-columns: minmax(0, 1fr); gap: 12px; } .paper { padding: 16px; }
  /* The texts come first on a narrow page; seven versions pushed them off it. */
  .rail:not(.versions) { display: flex; overflow-x: auto; } .rail:not(.versions) button { width: auto; flex: none; max-width: 240px; }
  .versions { display: flex; overflow-x: auto; gap: 6px; padding-bottom: 6px; } .versions li { flex: 0 0 210px; } .versions button { height: 100%; align-content: start; border: 1px solid var(--border-2); }
}
@media (pointer: coarse), (max-width: 760px) { .back, .tabs button, .which select { min-height: 44px; } h2 { font-size: 24px; } }
</style>
