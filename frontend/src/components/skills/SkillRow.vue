<script setup>
import { ago, counted, savedByWords, skillTitle } from '../../lib/skills.js'
defineProps({
  skill: { type: Object, required: true },
  // Where it was learned, when the list around it holds more than one library.
  library: { type: String, default: '' },
  learned: { type: Boolean, default: false }
})
defineEmits(['open'])
</script>
<template>
  <button type="button" class="skill-row" :data-skill="skill.id" @click="$emit('open', skill)">
    <span class="title">{{ skillTitle(skill.name) }}</span>
    <span v-if="skill.description" class="good-for">{{ skill.description }}</span>
    <span class="meta">
      <template v-if="learned"><span class="tag" :class="{ fresh: skill.version === 1 }">{{ skill.version === 1 ? 'New' : 'Improved' }}</span>
        {{ ago(skill.updatedAt) }} by {{ savedByWords(skill.savedBy) }}</template>
      <template v-else>{{ ago(skill.updatedAt) }}<template v-if="skill.version > 1"> · improved {{ counted(skill.version - 1, 'time') }}</template><template v-if="skill.fileCount"> · {{ counted(skill.fileCount, 'file') }}</template></template>
      <template v-if="library"> · <span data-skill-library>{{ library }}</span></template> · <code>{{ skill.name }}</code>
    </span>
  </button>
</template>
<style scoped>
/* Rows outside the window are not laid out, so a long list stays quick. */
.skill-row { display: grid; gap: 2px; width: 100%; padding: 12px 18px; border: 0; border-radius: 0; background: none; text-align: left; font-weight: 400; content-visibility: auto; contain-intrinsic-size: auto 88px; }
.skill-row + .skill-row { border-top: 1px solid var(--border); }
.skill-row:hover { background: var(--hover); }
.skill-row:focus-visible { outline-offset: -2px; }
.title { color: var(--strong); font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.good-for { color: var(--text); font-size: 14px; overflow-wrap: anywhere; }
.meta { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.meta code { font: 12px var(--mono); }
.tag { margin-right: 4px; padding: 1px 8px; border-radius: 999px; background: var(--soft); color: var(--text); font-size: 12px; font-weight: 600; }
.tag.fresh { background: var(--accent); color: var(--on-accent); }
</style>
