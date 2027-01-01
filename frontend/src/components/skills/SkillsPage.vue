<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { skillsFromLocation, skillsPath } from '../../lib/skills.js'
import SkillReader from './SkillReader.vue'
import SkillsOverview from './SkillsOverview.vue'

// The address says which skill is open and whose skills are listed, so the back button and a reload work.
const at = ref(skillsFromLocation(location))
const overview = ref(null), list = ref(null)
function follow() { at.value = skillsFromLocation(location) }
function go(to) { at.value = to; history.pushState({}, '', skillsPath(to)) }
onMounted(() => window.addEventListener('popstate', follow))
onBeforeUnmount(() => window.removeEventListener('popstate', follow))

async function back() {
  const { id } = at.value
  go({ id: null, session: at.value.session })
  await nextTick()
  list.value?.querySelector(`[data-skill="${CSS.escape(id)}"]`)?.focus()
}
</script>
<template>
  <!-- The list stays while a skill is open: coming back finds the same search at the same place. -->
  <div v-show="!at.id" ref="list" class="skills-page" data-skills-page>
    <SkillsOverview ref="overview" :session="at.session" @open="go({ id: $event.id, session: at.session })" @leave-session="go({ id: null, session: null })" />
  </div>
  <div v-if="at.id" class="skills-page">
    <!-- A new one for each skill: an answer that comes late then has nobody left to mislead. -->
    <SkillReader :key="at.id" :id="at.id" :restored="() => overview?.reload()" @back="back" />
  </div>
</template>
<style scoped>
.skills-page { flex: 1; min-width: 0; min-height: 0; padding: 26px 28px; overflow-y: auto; }
.skills-page > * { max-width: 1120px; }
@media (max-width: 760px) { .skills-page { padding: 14px 16px 20px; } }
</style>
