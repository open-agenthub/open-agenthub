<script setup>
// A session's state as a small card (#783): filled while it works, orange with a "?" or dot when it
// wants the person, an outline at rest, crossed when it failed. The shape carries the state as well
// as the colour, and the line next to it always says it in words.
import { computed } from 'vue'
import { questionTooltip, sessionMark } from '../lib/status.js'

const props = defineProps({ session: { type: Object, required: true } })
const mark = computed(() => sessionMark(props.session))
</script>
<template>
  <span v-if="session.questionOpen" class="mark ask" role="img" :title="questionTooltip(session)" :aria-label="questionTooltip(session)" data-session-question>?</span>
  <span v-else class="mark" :class="mark" aria-hidden="true" :data-session-mark="mark">{{ mark === 'failed' ? '×' : '' }}</span>
</template>
<style scoped>
.mark { flex: none; box-sizing: border-box; display: grid; place-items: center; width: 14px; height: 18px; border: 2px solid var(--muted); border-radius: 4px 4px 2px 2px; font-size: 12px; font-weight: 800; line-height: 1; }
.mark.work { border-color: var(--running); background: var(--running); }
/* Not steady work yet: half filled, so a start that hangs does not look like progress. */
.mark.start { border-color: var(--running); background: linear-gradient(to top, var(--running) 45%, transparent 45%); }
.mark.ask { border-color: var(--ask-strong); background: var(--ask-strong); color: var(--on-ask-strong); }
.mark.ask[data-session-question] { cursor: help; }
.mark.failed { border-color: var(--danger); color: var(--danger); }
</style>
