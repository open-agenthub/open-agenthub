<script setup>
import { ago, plural, title, who } from './words.js'
defineProps({ skill: { type: Object, required: true }, learned: { type: Boolean, default: false } })
defineEmits(['open'])
</script>
<template>
  <button type="button" class="skill-row" :data-skill="skill.name" @click="$emit('open', skill)">
    <span class="name">{{ title(skill.name) }}</span>
    <span class="good-for">{{ skill.description }}</span>
    <span v-if="learned" class="learned">
      <span class="tag" :class="{ fresh: skill.version === 1 }">{{ skill.version === 1 ? 'New' : 'Improved' }}</span>
      {{ ago(skill.updatedAt) }} by {{ who(skill.savedBy) }}</span>
    <span v-else class="learned">{{ ago(skill.updatedAt) }}<template v-if="skill.version > 1"> · improved {{ plural(skill.version - 1, 'time') }}</template><template v-if="skill.files"> · {{ plural(skill.files, 'file') }}</template></span>
  </button>
</template>
<style scoped>
/* Off screen rows are not laid out: a library of hundreds opens as fast as one of ten. */
.skill-row { display: grid; gap: 2px; width: 100%; padding: 12px 18px; border: 0; border-radius: 0; background: none; text-align: left; font-weight: 400; content-visibility: auto; contain-intrinsic-size: auto 88px; }
.skill-row + .skill-row { border-top: 1px solid var(--border); }
.skill-row:hover { background: var(--hover); }
.skill-row:focus-visible { outline-offset: -2px; }
.name { color: var(--strong); font-size: 16px; font-weight: 600; overflow-wrap: anywhere; }
.good-for { color: var(--text); font-size: 14px; overflow-wrap: anywhere; }
.learned { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.tag { margin-right: 4px; padding: 1px 8px; border-radius: 999px; background: var(--soft); color: var(--text); font-size: 12px; font-weight: 600; }
.tag.fresh { background: var(--accent); color: var(--on-accent); }
</style>
