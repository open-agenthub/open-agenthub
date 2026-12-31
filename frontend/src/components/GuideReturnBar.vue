<script setup>
import { computed } from 'vue'
import { demoStatus } from '../lib/onboarding.js'

// The slim bar that leads back into the getting-started guide (#692) from a page the guide sent
// the person to. Over a demo session it says what the demo is really doing, in words, so a
// newcomer does not have to read pod phases or a "Disconnected" badge while the agent starts.
const props = defineProps({
  resume: { type: Object, required: true },
  session: { type: Object, default: null },
  onSession: { type: Boolean, default: false }
})
defineEmits(['back', 'continue', 'close', 'home'])

const demo = computed(() => props.resume.kind === 'demo')
const status = computed(() => demo.value
  ? demoStatus(props.resume.demoKind, props.session, { asked: props.resume.asked, answered: props.resume.answered })
  : null)
const text = computed(() => {
  if (status.value) return status.value.text
  if (props.resume.kind === 'task') return 'Getting started — edit the task and start it. Cancel takes you back to the guide.'
  return 'Getting started'
})
// The chip under the conversation reads "Auto-approve on"; a newcomer meets it here first.
const autoApproveNote = computed(() => demo.value && props.onSession && props.session?.autoApprove && !props.resume.answered
  ? '“Auto-approve on” below means the agent acts without asking you first.' : '')
</script>
<template>
  <div class="banner guide-return" :class="status?.tone" role="status" data-guide-return>
    <span class="guide-return-text"><span data-guide-return-status>{{ text }}</span>
      <small v-if="autoApproveNote" data-guide-return-auto-approve>{{ autoApproveNote }}</small></span>
    <span class="guide-return-actions">
      <button v-if="resume.answered" type="button" class="primary" data-guide-return-continue @click="$emit('continue')">Continue the guide</button>
      <template v-else>
        <button v-if="demo && resume.asked && onSession" type="button" data-guide-return-home @click="$emit('home')">Go to the Inbox</button>
        <button type="button" class="primary" data-guide-return-open @click="$emit('back')">Back to the guide</button>
      </template>
      <button type="button" class="ghost" aria-label="Close the getting-started bar" data-guide-return-close @click="$emit('close')">✕</button>
    </span>
  </div>
</template>
<style scoped>
.banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 24px; font-size: 13px; border-bottom: 1px solid var(--border);
  color: var(--text); background: color-mix(in srgb, var(--accent) 8%, transparent); }
.banner.ok { background: color-mix(in srgb, var(--ok) 10%, transparent); }
.banner.warn { background: color-mix(in srgb, var(--warn) 12%, transparent); }
.banner.error { background: color-mix(in srgb, var(--danger) 10%, transparent); }
.guide-return-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.guide-return-text small { color: var(--muted-2); font-size: 12px; }
.guide-return-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.guide-return-actions button { min-height: 28px; min-width: 28px; }
@media (max-width: 760px) {
  .banner { padding-inline: 12px; flex-wrap: wrap; }
  .guide-return-actions button { min-height: 44px; min-width: 44px; }
}
</style>
