<script setup>
import { ref } from 'vue'
import ApprovalDetails from './ApprovalDetails.vue'
import { visibleText } from '../../lib/visible-text.js'

// The agent CLI is showing one of its own screens (#112): a menu is offered as buttons that send
// the keys a person would press in the terminal; a prompt for typed input points at the
// terminal drawer, which the viewer can open when needed. An entry that takes typed text instead
// of being picked ("Type something.", #250) is a text field whose content is sent as the answer.
// A multi-select list ticks its options one by one and moves on with its own step button
// ("Submit", "Next"); OpenCode then shows a review of the answers to submit (#284).
// A question tool's question, header and option descriptions come from the tool's own input
// (#343); with no menu recognised on the screen they are shown to be answered in the terminal.
// readonly: the person may not write to the session at all, as against canAnswer, which is also
// false while the agent is not live.
// autoApprove: whether the session answers approvals itself; the reason says why this one was not.
defineProps({ menu: Object, autoApprove: Boolean, canAnswer: Boolean, readonly: Boolean })
const emit = defineEmits(['choose', 'answer', 'step', 'confirm', 'back', 'page', 'cancel', 'open-terminal'])
const drafts = ref({})

function submit(number) {
  const text = drafts.value[number]?.trim()
  if (!text) return
  emit('answer', number, text)
  drafts.value[number] = ''
}
// Enter sends, as in the composer; Shift+Enter keeps a line break, which the CLI's field takes.
function onKeydown(event, number) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  submit(number)
}
</script>
<template>
  <section class="cli-menu" :class="{ approval: menu.approval || menu.kind === 'scrolled', answerable: canAnswer }" :role="menu.approval ? 'region' : 'status'" :aria-live="menu.approval ? null : 'polite'" :aria-label="menu.approval ? 'Approval' : null" data-cli-menu>
    <!-- For an approval only this line is announced: a screen reader would read out the whole command. -->
    <p class="cli-menu-head" :role="menu.approval ? 'status' : null">
      <span class="dot" aria-hidden="true"></span>
      <strong>{{ menu.approval ? 'The agent needs your approval' : menu.kind === 'scrolled' ? 'The agent waits for your answer' : menu.kind === 'question' || menu.header !== undefined ? 'The agent is asking'
        : /^Select login method/i.test(menu.title || '') ? 'Sign in to the agent CLI'
          : menu.kind === 'choice' ? 'The agent is showing a menu' : menu.kind === 'confirm' ? 'The agent is waiting for you to submit' : 'The agent is waiting for input' }}</strong>
      <span v-if="menu.header" class="cli-menu-header" data-cli-header>{{ menu.header }}</span>
    </p>
    <ApprovalDetails v-if="menu.approval" :approval="menu.approval" :readonly="readonly" :auto-approve="autoApprove" />
    <p v-if="menu.title" class="cli-menu-title" data-cli-title>{{ visibleText(menu.title) }}</p>
    <div v-if="menu.kind === 'question'" class="cli-menu-questions">
      <div v-for="(question, index) in menu.questions" :key="index" class="cli-menu-question" data-cli-question>
        <p v-if="question.header && menu.questions.length > 1" class="cli-menu-header">{{ question.header }}</p>
        <p class="cli-menu-title" data-cli-title>{{ question.question }}</p>
        <ol class="cli-menu-list">
          <li v-for="(option, number) in question.options" :key="number" data-cli-listed-option>
            <span class="option-text"><span>{{ option.label }}</span><span v-if="option.description" class="option-description">{{ option.description }}</span></span>
          </li>
        </ol>
      </div>
    </div>
    <div v-if="menu.kind === 'choice' && canAnswer" class="cli-menu-options" :class="{ pair: menu.approval && menu.options.length === 2 }">
      <template v-for="option in menu.options" :key="option.number">
        <form v-if="option.freeText" class="free-text" :class="{ current: option.selected }" :data-cli-free-text="option.number"
          @submit.prevent="submit(option.number)">
          <span class="number">{{ option.number }}</span>
          <textarea v-model="drafts[option.number]" rows="1" :placeholder="option.label.replace(/^\[[ ✔✓]\]\s*/, '').replace(/ · .*$/, '')"
            :aria-label="`Answer in your own words (option ${option.number})`" @keydown="onKeydown($event, option.number)"></textarea>
          <button type="submit" class="primary" :disabled="!drafts[option.number]?.trim()">Send</button>
        </form>
        <button v-else type="button" :class="{ current: option.selected }"
          :data-cli-option="option.number" @click="$emit('choose', option.number)">
          <span class="number">{{ option.number }}</span>
          <span class="option-text"><span>{{ visibleText(option.label) }}</span><span v-if="option.description" class="option-description" data-cli-option-description>{{ option.description }}</span></span>
        </button>
      </template>
      <button v-if="menu.step" type="button" class="step primary" :class="{ current: menu.step.selected }" data-cli-step
        @click="$emit('step')">{{ menu.step.label }} →</button>
    </div>
    <ApprovalDetails v-if="menu.kind === 'scrolled'" :approval="{ excerpt: menu.text }" />
    <div v-if="menu.kind === 'scrolled' && canAnswer" class="cli-menu-options">
      <button type="button" class="step primary" data-cli-back @click="$emit('back')">Show the answers</button>
    </div>
    <div v-if="menu.kind === 'confirm'" class="cli-menu-options" data-cli-confirm>
      <p v-for="(line, index) in menu.details || []" :key="index" class="detail">{{ line }}</p>
      <button v-if="canAnswer" type="button" class="step primary" data-cli-submit @click="$emit('confirm')">Submit answers</button>
    </div>
    <p class="cli-menu-hint">
      <!-- Someone who may not answer (a Viewer, a share link) is not told to (#667 review). -->
      <span class="cli-menu-how">{{ readonly ? 'Waiting for someone with write access to answer.'
        : menu.kind === 'scrolled' ? 'The agent terminal is scrolled up.'
        : menu.kind === 'confirm' ? 'Submit here or in the agent terminal.'
        : menu.kind === 'question' ? 'Answer it in the agent terminal.'
        : menu.kind !== 'choice' ? 'Type the answer in the agent terminal.'
          : menu.partial ? 'The terminal shows only part of the list; the rest is in the agent terminal.'
            : menu.step ? `Tick what applies, then ${menu.step.label}.` : 'Choose here or in the agent terminal.' }}</span>
      <!-- Reads a request that is longer than the terminal without a keyboard: the CLI pages, the card shows it. -->
      <button v-if="canAnswer && (menu.kind === 'scrolled' || menu.approval?.cut && !menu.approval.below)" type="button" class="link" data-cli-page-up @click="$emit('page', 'up')">Page Up</button>
      <button v-if="canAnswer && menu.kind === 'scrolled'" type="button" class="link" data-cli-page-down @click="$emit('page', 'down')">Page Down</button>
      <button type="button" class="link" data-cli-open-terminal @click="$emit('open-terminal', $event.currentTarget)">Open terminal</button>
      <button v-if="canAnswer" type="button" class="link" data-cli-cancel @click="$emit('cancel')">Cancel (Esc)</button>
    </p>
  </section>
</template>
<style scoped>
.cli-menu { margin: 0 auto 8px; width: calc(100% - 64px); max-width: 840px; padding: 12px 14px; border: 1px solid var(--warn); border-radius: 14px; background: var(--panel); font-size: 12px; box-sizing: border-box; }
.cli-menu-head { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; flex-wrap: wrap; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }
/* The whole question, wrapped: a long one scrolls inside the notice rather than being cut. */
.cli-menu-title { margin: 0 0 8px; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 30vh; overflow-y: auto; line-height: 1.45; }
.cli-menu-options { display: flex; flex-direction: column; gap: 4px; }
.cli-menu-header { padding: 1px 7px; border: 1px solid var(--border); border-radius: 999px; color: var(--muted); font-size: 11px; }
p.cli-menu-header { display: inline-block; margin: 0 0 6px; }
.option-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.option-description { color: var(--muted); font-size: 11px; }
.cli-menu-list { margin: 0 0 8px; padding-left: 22px; display: flex; flex-direction: column; gap: 4px; }
.cli-menu-options button { display: flex; gap: 8px; text-align: left; padding: 7px 10px; border-radius: 9px; font-size: 12px; overflow-wrap: anywhere; }
.cli-menu-options button.current, .free-text.current { border-color: var(--accent); }
.free-text { display: flex; align-items: flex-start; gap: 8px; padding: 4px 4px 4px 10px; border: 1px solid var(--border); border-radius: 9px; }
.free-text .number { padding-top: 5px; }
.cli-menu-options button.step { align-self: flex-start; justify-content: center; }
.detail { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.free-text textarea { flex: 1; min-width: 0; min-height: 26px; resize: vertical; font: inherit; font-size: 12px; padding: 4px 6px; box-sizing: border-box; }
.free-text button { flex: none; justify-content: center; }
.number { color: var(--muted-3); font-variant-numeric: tabular-nums; }
.cli-menu-hint { margin: 8px 0 0; color: var(--muted-3); font-size: 11px; }
.link { border: 0; background: none; min-height: 24px; padding: 0 4px; color: var(--accent); font-size: 11px; text-decoration: underline; }
/* A phone: the same sheet as a question to the person (DecisionBanner, #783), right above the composer. */
@media (max-width: 760px) {
  .cli-menu { width: 100%; max-width: none; max-height: 60%; overflow-y: auto; margin: 0 0 8px; padding: 14px 16px; border: 0; border-radius: 20px 20px 0 0; background: var(--ask); color: var(--strong); font-size: 14px; }
  /* What is asked for shrinks before the answers leave the screen. */
  .cli-menu.approval { display: flex; flex-direction: column; max-height: 92%; }
  .cli-menu.approval > * { flex: none; }
  .cli-menu.approval > .approval-details { flex: 0 1 auto; min-height: 160px; overflow-y: auto; }
  /* The links say it, and take one line without it. */
  .cli-menu.approval.answerable .cli-menu-how { display: none; }
  .cli-menu.approval .cli-menu-hint { margin-top: 2px; }
  .cli-menu-title { color: inherit; font-size: 17px; }
  .cli-menu-header { color: inherit; border-color: currentColor; font-size: 13px; }
  .cli-menu-options { gap: 8px; }
  .cli-menu-options button { min-height: 48px; align-items: center; background: var(--bg); color: var(--text); font-size: 16px; }
  .cli-menu-options button.step { align-self: stretch; background: var(--strong); color: var(--bg); }
  .free-text { align-items: center; background: var(--bg); } .free-text .number { padding: 0; }
  .free-text textarea { min-height: 44px; padding-block: 9px; font-size: 16px; }
  .option-description, .cli-menu-hint { color: inherit; font-size: 14px; }
  .cli-menu-options button .option-description { color: var(--muted); }
  .link { min-height: 44px; color: inherit; font-size: 14px; }
}
/* A short phone has no room for two rows of answers under the command and the reason. */
@media (max-width: 760px) and (max-height: 700px) {
  .cli-menu.approval { padding-block: 8px; }
  .cli-menu.approval > .approval-details { min-height: 172px; }
  .cli-menu.approval .cli-menu-title { margin-bottom: 4px; font-size: 15px; }
  .cli-menu-options.pair { flex-direction: row; }
  .cli-menu-options.pair button { flex: 1; }
}
</style>
