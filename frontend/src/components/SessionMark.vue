<script setup>
// A session's state (#783): a green dot while it runs (#826), otherwise a small card, orange
// with a "?" when it wants the person, an outline at rest, crossed when it failed. The shape carries the state as well
// as the colour, and the line next to it always says it in words.
import { computed, inject, ref } from 'vue'
import { questionTooltip, sessionMark } from '../lib/status.js'

const props = defineProps({ session: { type: Object, required: true } })
// An agent's own question (decision_request) is not in the session's record. Without it the row said
// "Waiting for your answer" next to the green dot.
const asking = inject('sessionsAsking', ref(new Set()))
const mark = computed(() => asking.value.has(props.session.id) ? 'ask' : sessionMark(props.session))
</script>
<template>
  <span v-if="session.questionOpen" class="mark ask" role="img" :title="questionTooltip(session)" :aria-label="questionTooltip(session)" data-session-question>?</span>
  <span v-else class="mark" :class="mark" aria-hidden="true" :data-session-mark="mark">{{ mark === 'failed' ? '×' : '' }}</span>
</template>
<style scoped>
.mark { flex: none; box-sizing: border-box; display: grid; place-items: center; width: 14px; height: 18px; border: 2px solid var(--muted); border-radius: 4px 4px 2px 2px; font-size: 12px; font-weight: 800; line-height: 1; }
/* The margins keep the card's 14 by 18 px, so names line up whatever the state. */
.mark.work, .mark.start { width: 12px; height: 12px; margin: 3px 1px; border-color: var(--running); border-radius: 50%; }
.mark.work { background: var(--running); }
/* Not running yet: half filled, so a start that hangs does not look like progress. */
.mark.start { background: linear-gradient(to top, var(--running) 45%, transparent 45%); }
.mark.ask { border-color: var(--ask-strong); background: var(--ask-strong); color: var(--on-ask-strong); }
.mark.ask[data-session-question] { cursor: help; }
.mark.failed { border-color: var(--danger); color: var(--danger); }
</style>
