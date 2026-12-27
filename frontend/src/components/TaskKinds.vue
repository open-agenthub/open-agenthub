<script setup>
// The kinds of work on New task (#783). Its own component because it stands in two places: above the
// text on a wide page, below it on a phone. Moving it with CSS alone would leave Tab in the old order.
import { computed } from 'vue'

const props = defineProps({
  /** { key, name, info, blocked }: `blocked` says why a kind cannot be chosen, or is empty. */
  kinds: { type: Array, required: true },
  modelValue: { type: String, required: true },
  // One row of names, with what the cards say in a line below.
  compact: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue'])
const notes = computed(() => props.compact ? [
  props.kinds.find(k => k.key === props.modelValue && !k.blocked)?.info,
  ...props.kinds.filter(k => k.blocked).map(k => `${k.name}: ${k.blocked}`)
].filter(Boolean) : [])
</script>

<template>
  <div class="kinds" :class="{ compact }" role="group" aria-label="Kind of work">
    <button v-for="k in kinds" :key="k.key" type="button" class="kind" :class="{ on: modelValue === k.key }" :aria-pressed="modelValue === k.key ? 'true' : 'false'"
      :data-kind="k.key" :disabled="!!k.blocked && modelValue !== k.key" @click="emit('update:modelValue', k.key)">
      <strong>{{ k.name }}</strong><span v-if="!compact">{{ k.blocked || k.info }}</span></button>
    <p v-for="note in notes" :key="note" class="note" data-kind-note>{{ note }}</p>
  </div>
</template>

<style scoped>
.kinds { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-bottom: 28px; }
.kind { display: flex; flex-direction: column; gap: 3px; min-height: 76px; padding: 12px 18px; border: 2px solid var(--border); border-radius: 16px; background: none; color: var(--text); text-align: left; white-space: normal; }
.kind strong { font-size: 18px; font-weight: 600; } .kind span { color: var(--muted); font-size: 15px; font-weight: 400; }
.kind:hover:not(:disabled) { border-color: var(--accent); }
.kind.on { border-color: var(--accent); background: var(--soft); }
.kind:disabled { opacity: 1; border-style: dashed; cursor: not-allowed; } .kind:disabled strong { color: var(--muted); }
.compact { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 14px 0 0; }
.compact .kind { min-height: 48px; padding: 4px 6px; border-radius: 12px; align-items: center; justify-content: center; text-align: center; }
.compact .kind strong { font-size: 16px; }
.note { grid-column: 1 / -1; margin: 0; color: var(--muted); font-size: 14px; }
</style>
