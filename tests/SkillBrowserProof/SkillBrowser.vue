<script setup>
// Both variants: the same overview and the same opened skill, in a page (B) or in the files browser (A).
import { ref } from 'vue'
import { LIBRARIES, SEARCH, SKILLS } from './fixtures.js'
import SkillOverview from './SkillOverview.vue'
import SkillReader from './SkillReader.vue'
const props = defineProps({ narrow: { type: Boolean, default: false } })
const state = new URLSearchParams(location.search).get('state') || ''
const library = ref(state === 'empty' ? 'travel' : LIBRARIES[0].id), query = ref(state === 'search' ? SEARCH.text : ''), problem = ref(state === 'error')
const open = ref(['open', 'diff'].includes(state) ? SKILLS[0] : null), changes = ref(state === 'diff')
const session = ref(!props.narrow && state === 'session' ? { id: 's1', title: 'Two invoices for order 10482' } : null)
function show(skill) { open.value = skill; changes.value = false }
</script>
<template>
  <div class="skill-page" :class="{ narrow }" data-skill-browser>
    <SkillReader v-if="open" :key="open.id" v-model:changes="changes" :skill="open" @back="open = null" />
    <SkillOverview v-else v-model:library="library" v-model:query="query" :problem="problem" :session="session" :narrow="narrow" @open="show" @retry="problem = false" @leave-session="session = null" />
  </div>
</template>
<style scoped>
.skill-page { flex: 1; min-width: 0; min-height: 0; padding: 26px 28px; overflow-y: auto; } .skill-page > * { max-width: 1120px; }
.narrow { --sheet: var(--pane-bg); height: 100%; box-sizing: border-box; padding: 14px 16px; }
@media (max-width: 760px) { .skill-page { padding: 20px 16px; } }
</style>
