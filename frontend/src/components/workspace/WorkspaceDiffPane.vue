<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { diffCount, diffLines } from '../../lib/diff-lines.js'
import { api, getSharedWorkspaceDiff } from '../../api.js'
const props = defineProps({ sessionId: { type: String, required: true }, sharedToken: { type: String, default: null }, active: { type: Boolean, default: true } })
const comparison = ref('base'), result = ref(null), error = ref('')
let timer, generation = 0, disposed = false
async function refresh() {
  clearTimeout(timer)
  if (disposed || !props.active || document.hidden) return
  const current = ++generation
  try {
    const next = props.sharedToken ? await getSharedWorkspaceDiff(props.sharedToken, comparison.value) : await api.workspaceDiff(props.sessionId, comparison.value)
    if (current !== generation || disposed) return
    result.value = next; error.value = ''
  } catch {
    if (current !== generation || disposed) return
    result.value = null; error.value = 'Changes are unavailable. The session must be running with a compatible runtime.'
  } finally {
    if (current === generation && !disposed) timer = setTimeout(refresh, 3000)
  }
}
function restart() { generation++; result.value = null; clearTimeout(timer); void refresh() }
function visibilityChanged() { if (document.hidden) { generation++; clearTimeout(timer) } else restart() }
onMounted(() => { document.addEventListener('visibilitychange', visibilityChanged); void refresh() })
watch(() => [props.sessionId, props.sharedToken, props.active, comparison.value], restart)
onBeforeUnmount(() => { disposed = true; generation++; clearTimeout(timer); document.removeEventListener('visibilitychange', visibilityChanged) })
const omission = { binary: 'Binary file', large: 'Large file — patch omitted', limit: 'Response limit — patch omitted', symlink: 'Symbolic link — patch omitted', unavailable: 'File changed or could not be read' }
// Parsed once per answer, not per render: a large diff has thousands of lines.
const repositories = computed(() => (result.value?.repositories || []).map(repo => ({ ...repo,
  files: (repo.files || []).map(file => { const rows = file.omitted ? [] : diffLines(file.patch); return { ...file, rows, count: file.omitted ? '' : diffCount(rows) } }) })))
</script>
<template>
  <section class="diff-pane" data-workspace-diff aria-label="Code changes">
    <div class="diff-toolbar">
      <label>Compare with <select v-model="comparison" aria-label="Diff comparison"><option value="base">Branch base</option><option value="head">Current commit (HEAD)</option></select></label>
    </div>
    <p v-if="error" role="status">{{ error }}</p>
    <!-- Only the first read: the pane reads again every few seconds, and a word that comes and goes
         with it says nothing. -->
    <div v-if="!result && !error" class="reading" data-diff-loading>
      <p role="status">Reading the changes…</p>
      <div v-for="n in 2" :key="n" class="skeleton" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    </div>
    <template v-if="result">
      <p v-if="result.truncated" role="status">Some changes were omitted because the review limit was reached.</p>
      <p v-if="!result.repositories.length" class="nothing">No repositories found in this session.</p>
      <section v-for="repo in repositories" :key="repo.path">
        <h3>{{ repo.path }} <small v-if="repo.base">{{ repo.base.slice(0, 12) }}</small></h3>
        <p v-if="repo.error">Repository could not be read.</p><p v-else-if="!repo.files.length" class="nothing" data-diff-empty>{{ comparison === 'head' ? 'No changes since the current commit.' : 'No changes since the branch base.' }}</p>
        <details v-for="file in repo.files" :key="file.path" open>
          <summary><span class="path">{{ file.path }}</span><span v-if="file.count" class="count">{{ file.count }}</span></summary>
          <p v-if="file.omitted">{{ omission[file.omitted] || 'Patch omitted' }}</p>
          <pre v-else tabindex="0" :aria-label="`Changes in ${file.path}`"><code><span v-for="(row, index) in file.rows" :key="index" class="row" :class="row.kind"><span class="number" aria-hidden="true">{{ row.number }}</span><span class="mark">{{ row.mark }}</span>{{ row.text }}{{ '\n' }}</span></code></pre>
        </details>
      </section>
    </template>
  </section>
</template>
<style scoped>
.diff-pane { height: 100%; box-sizing: border-box; overflow: auto; color: var(--text); background: var(--bg); font-size: 15px; }
.diff-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 4px 10px; color: var(--muted); }
.diff-toolbar label { display: flex; align-items: center; gap: 8px; margin: 0; }
select { width: auto; max-width: 100%; min-height: 40px; }
p, h3 { margin: 10px 4px; overflow-wrap: anywhere; } h3 { font-size: 15px; } small { font-weight: normal; color: var(--muted); }
details { margin-bottom: 12px; overflow: hidden; border-radius: 16px; background: var(--panel-2); }
summary { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; min-height: 48px; box-sizing: border-box; padding: 8px 18px; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 16px; }
.path { min-width: 0; overflow-wrap: anywhere; font-weight: 600; } .count { color: var(--muted); }
details > p { margin: 0 18px 14px; }
pre { overflow-x: auto; margin: 0; padding: 0 0 12px; font: 14px/1.75 var(--mono); tab-size: 4; }
/* As wide as the longest line, so a coloured row does not end where the pane did before scrolling. */
code { display: block; width: max-content; min-width: 100%; font: inherit; }
.row { display: block; padding-right: 18px; }
.number { display: inline-block; width: 52px; color: var(--muted); text-align: right; user-select: none; }
.mark { display: inline-block; width: 30px; text-align: center; }
.addition { color: var(--diff-add-fg); background: var(--diff-add-bg); } .deletion { color: var(--diff-del-fg); background: var(--diff-del-bg); } .hunk { color: var(--diff-hunk); } .metadata { color: var(--diff-meta); }
.nothing { padding: 18px; border-radius: 16px; background: var(--panel-2); color: var(--muted); }
.reading p { color: var(--muted); }
.skeleton { display: grid; gap: 14px; margin-bottom: 12px; padding: 18px; border-radius: 16px; background: var(--panel-2); }
.skeleton i { height: 12px; border-radius: 6px; background: var(--soft); animation: reading 1.4s ease-in-out infinite alternate; }
.skeleton i:first-child { width: 40%; } .skeleton i:nth-child(3) { width: 82%; } .skeleton i:last-child { width: 64%; }
@keyframes reading { from { opacity: .45; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .skeleton i { animation: none; } }
@media (pointer: coarse) { select { min-height: 44px; } }
</style>
