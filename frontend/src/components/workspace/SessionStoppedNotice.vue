<script setup>
import { formatNextRun } from '../../lib/schedule.js'
import SessionTask from '../SessionTask.vue'
import MissingSchedule from '../MissingSchedule.vue'
import { computed } from 'vue'
import { sessionCapabilities } from '../../lib/access.js'
import { interruptionText, isSessionStopped } from '../../lib/status.js'
const props = defineProps({ session: { type: Object, required: true }, sharedToken: { type: String, default: null },
  // Nothing saved yet, e.g. before a schedule's first run: there is no conversation "above" to read.
  conversationEmpty: { type: Boolean, default: false } })
defineEmits(['resume', 'failure-details', 'memory-limit'])
// A restart after an interruption (#621) is announced here too: the session is not usable yet,
// and its phase alone would not say why.
const stopped = computed(() => isSessionStopped(props.session) || props.session.interruption?.state === 'restarting')
const interruption = computed(() => interruptionText(props.session))
const title = computed(() => props.session.stoppedBy ? 'Stopped by ' + props.session.stoppedBy
  : props.session.interruption?.state === 'restarting' ? 'Restarting after an interruption'
  : props.session.interruption?.state === 'gaveUp' ? 'Paused after an interruption'
  : ({ Paused: 'Session is paused', Succeeded: 'Session has finished', Failed: 'Session has failed',
    Scheduled: 'Session is waiting for its schedule' }[props.session.phase] || 'Session is stopped'))
const canManage = computed(() => !props.sharedToken && sessionCapabilities(props.session).canManage)
const canResume = computed(() => canManage.value && props.session.canResume)
// The hub's own words (SessionInterruptionPolicy.OutOfMemoryReason). Resuming with the same limit ends the
// same way, and the field was three steps away: ⋯, Edit session, More options. A routine's resources are
// not set in Edit session.
const outOfMemory = computed(() => props.session.phase === 'Failed' && !props.session.interruption && /^Ran out of memory\b/.test(props.session.failureReason || ''))
// A run that stopped at a sign-in, a code or a captcha (RunBlocks.Prefix): its second sentence says what to do instead.
const runBlocked = computed(() => props.session.phase === 'Failed' && (props.session.failureReason || '').startsWith('The run stopped: '))
// Only the whole sentence that asks for a higher limit. At the hub's maximum it says something else, and
// the field would refuse a higher value.
const asksForMore = computed(() => /^Ran out of memory(?: \(limit [^()]+\)|\. The last estimate was [\d.<]+ of [\d.<]+ GiB, \d+ s before it stopped\. The session probably reached its limit)?\. Increase the session's memory limit, then resume it\.$/.test(props.session.failureReason || ''))
const canRaise = computed(() => outOfMemory.value && asksForMore.value && canManage.value && props.session.mode !== 'Scheduled')
</script>
<template>
  <section v-if="stopped" class="stopped-notice" role="status" data-session-stopped>
    <span class="stopped-icon" aria-hidden="true">■</span>
    <div class="stopped-text">
      <strong v-if="session.scheduleState !== 'missing'">{{ title }}</strong>
      <span v-if="interruption" data-session-interruption>{{ interruption }}</span>
      <span v-if="session.failureReason && !session.interruption" class="failure-summary" :class="{ whole: outOfMemory || runBlocked }">{{ session.failureReason.split('\n')[0] }}</span>
      <button v-if="session.failureReason && !session.interruption" type="button" class="link" data-stopped-failure-details @click="$emit('failure-details')">View failure details</button>
      <span v-if="session.mode === 'Scheduled' && session.nextRunAt" data-scheduled-next-run>Next planned run · {{ formatNextRun(session.nextRunAt, session.timeZone) }}. A previous job may delay it.</span>
      <MissingSchedule :session="session" :readonly="!!sharedToken" />
      <!-- Before the first run there is no conversation that would show it (#724). Only the owner's
           session record carries the task; a share does not, so recipients see no more than before. -->
      <SessionTask v-if="session.mode === 'Scheduled' && session.prompt" :text="session.prompt" class="stopped-task" />
      <span v-if="session.interruption?.state === 'restarting'">Your conversation stays readable above and continues once the agent is back.</span>
      <span v-else-if="!conversationEmpty">The agent is not running. Your conversation stays readable above.</span>
      <!-- A waiting schedule already says so in its title and next run. -->
      <span v-else-if="session.phase !== 'Scheduled'" data-stopped-not-running>The agent is not running.</span>
    </div>
    <button v-if="canRaise" type="button" data-stopped-memory-limit @click="$emit('memory-limit')">Change memory limit</button>
    <button v-if="canResume" type="button" class="primary" data-stopped-resume @click="$emit('resume', session.id)"><span aria-hidden="true">▶</span> Resume</button>
  </section>
</template>
<style scoped>
/* Compact (#579): it stands for as long as the session is stopped, so every pixel of it is one
   the conversation above does not get. */
.stopped-notice { display: flex; flex: none; align-items: center; gap: 10px; padding: 8px 16px; border-top: 1px solid var(--warn); background: var(--panel-2); color: var(--strong); }
.stopped-icon { color: var(--warn); font-size: 18px; }
.stopped-text { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 2px; }
.failure-summary { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* It ends with what to do, which a phone cut off. */
.failure-summary.whole { white-space: normal; }
.stopped-text strong { font-size: 13px; }
.stopped-text .link { align-self: flex-start; min-height: 24px; padding: 0; border: none; background: none; color: var(--accent); font-size: 12px; text-decoration: underline; }
.stopped-text .link { margin-left: 0; }
/* Touch: the Resume button and the details link are 44 px targets (#699). */
@media (pointer: coarse) { .stopped-text .link, button { min-height: 44px; } }
.stopped-task { margin: 2px 0; }
.stopped-text > span { font-size: 12px; line-height: 1.5; color: var(--muted); }
button { flex: none; padding: 6px 14px; border-radius: 9px; font-size: 12px; }
/* Two lines on a phone: the notice stands under the conversation for as long as the session waits. */
@media (max-width: 640px) { .stopped-task :deep(.task-text.clamped) { -webkit-line-clamp: 2; } }
@media (max-width: 640px) { .stopped-notice { padding: 12px; gap: 10px; flex-wrap: wrap; } .stopped-text { flex-basis: calc(100% - 30px); } button { margin-left: 28px; } button ~ button { margin-left: 0; } }
</style>
