<script setup>
import DownloadLines from './DownloadLines.vue'
import PendingActions from './PendingActions.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onShownAgain } from '../../lib/shown-again.js'
import { renderMarkdown } from '../../lib/markdown.js'
import { renderMermaidBlocks } from '../../lib/mermaid.js'
import { fullMessageTime, isoMessageTime, shortMessageTime } from '../../lib/message-time.js'
import { groupWork } from '../../lib/work-steps.js'
import { groupNotices } from '../../lib/notices.js'
import ConversationNotice from './ConversationNotice.vue'
import NoticeMark from './NoticeMark.vue'
import WorkLog from './WorkLog.vue'
import MessageActions from './MessageActions.vue'
import ConversationImage from './ConversationImage.vue'

// inviting: the person can give this session a task. Otherwise — a finished run, a read-only
// share, an autonomous session — an empty conversation is a record with nothing saved in it,
// and "Give your agent a task" would point at a composer that is not there.
// pending: sent or fleet messages the agent has not taken yet (#153), { key, label, state, text,
// dismissible, sendNow, interruptSend }; shown after the conversation and gone once the
// conversation holds them. sendNow / interruptSend offer to deliver one at once (#261).
// starting: the session is live but its agent has written nothing yet — the pod is pending or the
// agent is still coming up. An empty conversation is then expected, not a failure, so this wins over
// a load error (#241); polling keeps going and the first entry replaces it.
const props = defineProps({ sessionId: String, sharedToken: String, items: { type: Array, default: () => [] }, loading: Boolean, error: String, starting: String, emptyText: { type: String, default: 'No saved conversation.' }, canQuote: Boolean, source: String, inviting: Boolean,
  hasEarlier: Boolean, startIndex: { type: Number, default: 0 }, pending: { type: Array, default: () => [] },
  // Approvals decided in this view (#579), { key, text, at }: one line each after the conversation,
  // where the full prompt with its buttons stood until it was answered.
  decided: { type: Array, default: () => [] },
  // The agent's own step list ({ done, total, current }), when it keeps one (#783).
  steps: { type: Object, default: null } })
const emit = defineEmits(['find-covered', 'quote', 'retry', 'dismiss-pending', 'send-pending', 'load-earlier'])
const scroller = ref(null)
const query = ref('')
const following = ref(true)
let earlierHeight = null
let earlierTop = 0
function earlier() {
  earlierHeight = scroller.value?.scrollHeight ?? null
  earlierTop = scroller.value?.scrollTop ?? 0
  following.value = false
}
const visible = computed(() => groupNotices(groupWork(props.items.map((item, index) => ({ ...item, index: props.startIndex + index })))))
const foundIndex = computed(() => findOpen.value ? currentIndex.value : null)
function onScroll() {
  const el = scroller.value
  // Hidden, every number is 0 and reads as "at the end".
  if (!el.clientHeight) return
  following.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}
function latest() {
  following.value = true
  nextTick(() => { if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight })
}

// Find (#712). It used to be a filter in a toolbar above the conversation; the toolbar is gone and
// find opens from the session bar as a row floating over the conversation's bottom edge, so
// opening it moves nothing. It marks and steps through matches in place instead of hiding the
// rest: a match is mostly worth reading with the turn around it, and a filtered list cannot say
// "3 of 7". It covers the messages loaded so far, as the filter did.
const findOpen = ref(false)
const findInput = ref(null)
const current = ref(-1)
let returnFocus = null
const needle = computed(() => query.value.trim().toLocaleLowerCase())
// Every occurrence is a hit, counted and stepped through one by one, as the browser's find does:
// a long tool output with the word on lines 3 and 97 is two places to look, not one. The hits are
// read from the rendered DOM, so "n of m" counts what can be seen (markdown removed, buttons and
// time stamps left out), and the Ranges are kept outside Vue's reactivity.
const hits = ref([])
let hitRanges = []
const currentHit = computed(() => hits.value[current.value] || null)
const currentIndex = computed(() => currentHit.value?.index ?? null)
const findCount = computed(() => !needle.value ? '' : hits.value.length ? `${current.value + 1} of ${hits.value.length}` : 'No matches')
async function openFind() {
  if (!findOpen.value) returnFocus = document.activeElement
  findOpen.value = true
  await nextTick()
  findInput.value?.focus()
  findInput.value?.select()
}
function closeFind() {
  if (!findOpen.value) return
  findOpen.value = false
  query.value = ''
  hits.value = []
  hitRanges = []
  clearHighlights()
  const back = returnFocus
  returnFocus = null
  if (back?.isConnected && typeof back.focus === 'function') back.focus()
}
function toggleFind() { findOpen.value ? closeFind() : openFind() }
// The newest hit first: in a conversation the recent turn is the likely one, and Enter walks
// back in time from there, as a chat's search does.
async function step(delta) {
  const count = hits.value.length
  if (!count) return
  current.value = (current.value + delta + count) % count
  await nextTick()
  paint({ scroll: true })
}
// Escape works anywhere in the row; Enter and the arrows step only from the field. On a focused
// button Enter is the button's own activation: handled here as well, it stepped back once more
// instead of closing (review of #713).
function onFindKey(event) {
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); return }
  if (event.target !== findInput.value) return
  if (event.key === 'Enter') { event.preventDefault(); void step(event.shiftKey ? 1 : -1) }
  else if (event.key === 'ArrowUp') { event.preventDefault(); void step(-1) }
  else if (event.key === 'ArrowDown') { event.preventDefault(); void step(1) }
}

// The matched words are marked with the CSS Custom Highlight API: it paints ranges without
// touching the DOM, so markdown, mermaid and the message actions stay as rendered. Where the
// browser lacks it, the outline on the current message still shows where it is.
const highlights = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined' ? CSS.highlights : null
function clearHighlights() {
  highlights?.delete('conversation-find')
  highlights?.delete('conversation-find-current')
}
function rangesIn(element, text) {
  const ranges = []
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    // The Copy and Quote buttons and the time stamps are on every message: matching "copy" or
    // "pm" there would count the page's chrome, not the conversation.
    // Text of a row inside this one is counted there: an output sits inside its command.
    acceptNode: node => node.parentElement?.closest('button, time') || node.parentElement?.closest('[data-find-index]') !== element ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue
    const lower = value.toLocaleLowerCase()
    // A case mapping that changes the length would put the range on the wrong letters.
    if (lower.length !== value.length) continue
    for (let at = lower.indexOf(text); at >= 0; at = lower.indexOf(text, at + text.length)) {
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + text.length)
      ranges.push(range)
    }
  }
  return ranges
}
// Read the hits from the DOM again. keep: the same query, new messages or a re-render, so the
// hit being looked at stays current (by message and occurrence); otherwise start at the newest.
function collect({ keep = false } = {}) {
  const root = scroller.value
  const before = keep ? currentHit.value : null
  const found = []
  hitRanges = []
  if (root && findOpen.value && needle.value) {
    for (const element of root.querySelectorAll('[data-find-index]')) {
      const index = Number(element.dataset.findIndex)
      rangesIn(element, needle.value).forEach((range, nth) => { found.push({ index, nth }); hitRanges.push(range) })
    }
  }
  hits.value = found
  const kept = before ? found.findIndex(hit => hit.index === before.index && hit.nth === before.nth) : -1
  current.value = kept >= 0 ? kept : found.length - 1
}
// Center the current hit in every scroller it sits in, innermost first: a tool log scrolls inside
// its own 384 px box, and scrolling only the conversation left a late line out of sight. The
// conversation's bottom edge is reduced by the find row floating over it.
function reveal(range, target) {
  const root = scroller.value
  // A step sits inside its folded group: both open.
  for (let el = target; el && el !== root; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true
  if (typeof range?.getBoundingClientRect !== 'function') { target?.scrollIntoView?.({ block: 'center' }); return }
  const row = root.parentElement?.querySelector('[data-conversation-find]')
  for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el)
    if (el === root || (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight)) {
      const box = el.getBoundingClientRect()
      const bottom = el === root && row ? Math.min(box.bottom, row.getBoundingClientRect().top - 8) : box.bottom
      const hit = range.getBoundingClientRect()
      if (hit.top < box.top || hit.bottom > bottom) el.scrollTop += hit.top - box.top - (bottom - box.top - hit.height) / 2
    }
    if (el === root) break
  }
}
function paint({ scroll = false } = {}) {
  clearHighlights()
  const root = scroller.value
  if (!root || !findOpen.value || !needle.value) return
  const target = currentIndex.value === null ? null : root.querySelector(`[data-find-index="${currentIndex.value}"]`)
  // Only when the hit changes: a poll that brings new messages must not pull the view back.
  if (scroll && target) reveal(hitRanges[current.value], target)
  if (!highlights) return
  highlights.set('conversation-find', new Highlight(...hitRanges.filter((_, i) => i !== current.value)))
  highlights.set('conversation-find-current', new Highlight(...(hitRanges[current.value] ? [hitRanges[current.value]] : [])))
}
watch([needle, findOpen], async () => { await nextTick(); collect(); await nextTick(); paint({ scroll: true }) })

// Ctrl+F (⌘F on a Mac) finds in the conversation while it is on screen. Not from inside a
// terminal, where the CLI or the shell owns the key, and a second press while find has focus
// is left to the browser, whose own find still reaches the rest of the page. On a Mac only ⌘:
// Ctrl+F there moves the caret in a text field.
const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')
function onWindowKey(event) {
  if (event.key !== 'f' && event.key !== 'F') return
  if (event.altKey || event.shiftKey || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return
  if (event.target?.closest?.('.xterm, [role="dialog"], [data-browser-canvas]')) return
  if (findOpen.value && event.target === findInput.value) return
  event.preventDefault()
  // Behind a pane that covers the chat, a field cannot take the focus: the parent shows the chat first.
  if (onScreen()) void openFind()
  else emit('find-covered')
}
let stopWatching = () => {}
onMounted(() => {
  window.addEventListener('keydown', onWindowKey)
  stopWatching = onShownAgain(scroller.value, () => { if (following.value) scroller.value.scrollTop = scroller.value.scrollHeight })
})
onBeforeUnmount(() => { stopWatching(); window.removeEventListener('keydown', onWindowKey); clearHighlights() })
function onScreen() { return Boolean(scroller.value?.getClientRects().length) }
defineExpose({ openFind, closeFind, toggleFind, findOpen, onScreen })

watch([() => props.items, () => props.pending, () => props.decided], async () => {
  await nextTick()
  if (earlierHeight !== null && scroller.value) {
    // Native scroll anchoring may already have moved scrollTop; adding to it moves twice.
    scroller.value.scrollTop = earlierTop + scroller.value.scrollHeight - earlierHeight
    earlierHeight = null
  }
  if (following.value && !(findOpen.value && needle.value) && scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
  if (scroller.value) void renderMermaidBlocks(scroller.value)
  if (findOpen.value && needle.value) { collect({ keep: true }); await nextTick(); paint() }
}, { immediate: true })
</script>

<template>
  <!-- Which record this is — the CLI's own conversation or text recovered from the terminal — is
       the region's name and find's placeholder now that the toolbar that printed it is gone (#712). -->
  <section class="conversation" :class="{ finding: findOpen }" :aria-label="source === 'native' || !source ? 'Conversation' : 'Terminal history'" data-workspace-conversation
    :data-conversation-source="source || null">
    <div ref="scroller" class="conversation-scroll" @scroll.passive="onScroll">
      <div class="timeline">
        <button v-if="hasEarlier" type="button" :disabled="loading" data-load-earlier @click="earlier(); $emit('load-earlier')">Load earlier messages</button>
        <div v-if="starting && !items.length" class="empty starting" role="status" aria-live="polite" data-conversation-starting>
          <span class="starting-mark" aria-hidden="true"></span>
          <h2>Session starting</h2>
          <p>{{ starting }}</p>
        </div>
        <p v-else-if="loading && !items.length" class="empty" role="status">Loading conversation…</p>
        <div v-else-if="error" class="empty" role="alert">{{ error }} <button type="button" @click="$emit('retry')">Retry</button></div>
        <p v-else-if="!items.length && !inviting" class="empty" data-conversation-empty>{{ emptyText }}</p>
        <div v-else-if="!items.length && !pending.length" class="empty">
          <span class="empty-symbol" aria-hidden="true">✳</span>
          <h2>Your agent’s workspace</h2>
          <p>Give your agent a task. Follow the conversation here and open the terminal whenever you need it.</p>
        </div>
        <template v-for="item in visible" :key="item.index">
          <div v-if="item.role === 'boundary'" :data-find-index="item.index" :class="{ 'find-current': findOpen && item.index === currentIndex }" class="conversation-boundary" role="separator" data-conversation-boundary>{{ item.text }}</div>
          <!-- Something the CLI did on its own, such as a model switch: a line of the record, not a turn. -->
          <ConversationNotice v-else-if="item.role === 'note'" :item="item" :current="foundIndex" />
          <details v-else-if="item.role === 'tasks'" class="task-group" data-task-group :data-notice-state="item.state">
            <summary><NoticeMark v-if="item.state === 'failed'" state="failed" />{{ item.label }}</summary>
            <ConversationNotice v-for="task in item.items" :key="task.index" :item="task" :current="foundIndex" />
          </details>
          <!-- What the agent did between two messages is one line (#783); each call opens inside it. -->
          <template v-else-if="item.role === 'work'">
          <details class="work-group" data-work-group>
            <summary>{{ item.label }}</summary>
            <WorkLog v-for="step in item.items" :key="step.index" :data-find-index="step.index" :class="{ 'find-current': findOpen && step.index === currentIndex }" :label="step.label" :state="step.role === 'result' ? 'output' : ''">
              <pre>{{ step.text }}</pre>
            </WorkLog>
          </details>
          <!-- After the steps, not inside: a secret of the person was used, and where. -->
          <p v-for="(typed, i) in item.typed || []" :key="`${item.index}-typed-${i}`" class="typed-secret" data-typed-secret>Typed <b>{{ typed.name }}</b> on {{ typed.site }}</p>
          </template>
          <article v-else class="message" :class="['message-' + item.role, { 'find-current': findOpen && item.index === currentIndex }]" :data-workspace-role="item.role"
            :data-find-index="item.index">
            <span class="message-label">{{ item.label }}<time v-if="item.at" class="message-time" :datetime="isoMessageTime(item.at)"
              :title="fullMessageTime(item.at)" data-message-time>{{ shortMessageTime(item.at) }}</time></span>
            <!-- What the person or the model wrote is markdown, as in the streaming Workspace;
                 scrollback text stays verbatim, where markdown rules would mangle a listing. -->
            <div v-if="item.role === 'assistant' || item.role === 'user' || item.role === 'fleet'" class="md" v-html="renderMarkdown(item.text)"></div>
            <pre v-else>{{ item.text }}</pre>
            <ConversationImage v-for="file in item.attachments || []" :key="file.id" :file="file" :session-id="sessionId" :shared-token="sharedToken" />
            <MessageActions :text="item.text" :can-quote="canQuote" @quote="$emit('quote', $event)" />
          </article>
        </template>
        <DownloadLines />
        <p v-for="entry in decided" :key="entry.key" class="conversation-note decided" data-decided-approval
          :data-decision="entry.decision">{{ entry.text }}<time v-if="entry.at" class="message-time"
            :datetime="isoMessageTime(entry.at)" :title="fullMessageTime(entry.at)">{{ shortMessageTime(entry.at) }}</time></p>
        <!-- Only the agent's own list, never an estimate: no list, no card. -->
        <div v-if="steps" class="step-card" data-agent-steps>
          <strong>{{ steps.current || 'Working through its list' }}</strong><span class="step-count">{{ steps.done }} of {{ steps.total }} steps</span>
          <span class="step-bar" aria-hidden="true"><span :style="{ width: `${steps.done / steps.total * 100}%` }"></span></span>
        </div>
        <ol v-if="pending.length" class="pending" aria-label="Waiting for the agent" data-pending-messages>
          <li v-for="entry in pending" :key="entry.key" class="message message-pending" :class="'pending-' + entry.kind" data-pending-message :data-pending-kind="entry.kind">
            <span class="message-label">{{ entry.label }} <span class="pending-state">· {{ entry.state }}</span><time v-if="entry.at" class="message-time"
              :datetime="isoMessageTime(entry.at)" :title="fullMessageTime(entry.at)" data-message-time>{{ shortMessageTime(entry.at) }}</time></span>
            <pre>{{ entry.text }}</pre>
            <PendingActions :entry="entry" @send="$emit('send-pending', entry.key, $event)" />
            <button v-if="entry.dismissible" type="button" class="pending-dismiss" aria-label="Stop showing as pending" title="Stop showing as pending"
              data-pending-dismiss @click="$emit('dismiss-pending', entry.key)">✕</button>
          </li>
        </ol>
      </div>
    </div>
    <button v-if="!following && items.length" class="jump-latest" type="button" @click="latest">↓ Jump to latest</button>
    <!-- Over the conversation's bottom edge, under the last line rather than above the first: it opens
         from the session bar below, and nothing shifts when it does. -->
    <div v-if="findOpen" class="conversation-find" role="search" aria-label="Find in conversation" data-conversation-find @keydown="onFindKey">
      <input ref="findInput" v-model="query" type="search" enterkeyhint="search" autocomplete="off" spellcheck="false"
        :aria-label="source === 'native' || !source ? 'Find in conversation' : 'Find in terminal history'"
        :placeholder="source === 'native' || !source ? 'Find in conversation…' : 'Find in terminal history…'" data-find-input>
      <span class="find-count" role="status" aria-live="polite" data-find-count>{{ findCount }}</span>
      <button type="button" class="find-btn" aria-label="Previous match (older)" title="Previous match — Enter or ↑" :disabled="hits.length < 2" data-find-prev @click="step(-1)">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6" /></svg></button>
      <button type="button" class="find-btn" aria-label="Next match (newer)" title="Next match — Shift+Enter or ↓" :disabled="hits.length < 2" data-find-next @click="step(1)">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg></button>
      <button type="button" class="find-btn" aria-label="Close find" title="Close — Escape" data-find-close @click="closeFind">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
    </div>
  </section>
</template>

<style scoped>
.conversation { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; }
.conversation-scroll { flex: 1; overflow-y: auto; min-height: 0; }
.timeline { display: flex; flex-direction: column; max-width: 840px; margin: auto; padding: 12px 32px 24px; gap: 12px; }
.conversation-boundary { display: flex; align-items: center; gap: 12px; color: var(--muted-3); font-size: 12px; padding: 16px 0; }
.conversation-boundary::before, .conversation-boundary::after { content: ""; flex: 1; border-top: 1px solid var(--border-2); }
.conversation-note { margin: 0; color: var(--muted-3); font-size: 12px; text-align: center; overflow-wrap: anywhere; }
.conversation-note.decided { text-align: left; font-family: var(--mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.task-group > summary { display: flex; justify-content: center; align-items: center; min-height: 24px; padding: 2px 6px; border-radius: 6px; color: var(--muted-3); font-size: 12px; text-align: center; gap: 6px; list-style: none; cursor: pointer; }
.task-group > summary::-webkit-details-marker { display: none; }
.task-group > summary::after { content: '›'; font-size: 16px; line-height: 1; }
.task-group[open] > summary::after { transform: rotate(90deg); }
.task-group > summary:hover { color: var(--strong); }
.task-group > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.message { min-width: 0; font-size: 16px; line-height: 1.5; padding: 4px 0; }
.message-label { display: block; margin-bottom: 8px; color: var(--muted-3); font-size: 11px; font-weight: 600; }
.message-user { align-self: flex-end; max-width: 88%; padding: 12px 17px; background: var(--soft); color: var(--text); border-radius: 18px 18px 4px 18px; }
.typed-secret { margin: 0; color: var(--muted); font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; } .typed-secret b { color: var(--strong); font-weight: 600; }
.work-group > summary { width: fit-content; min-height: 24px; padding: 2px 6px 2px 0; border-radius: 6px; color: var(--muted); font-size: 15px; line-height: 1.6; cursor: pointer; }
.work-group > summary:hover { color: var(--strong); }
.work-group > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.work-group[open] > summary { margin-bottom: 4px; }
.step-card { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px 12px; padding: 16px; border-radius: 16px; background: var(--panel-2); font-size: 15px; }
.step-card strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--strong); }
.step-count { font-weight: 600; font-variant-numeric: tabular-nums; }
.step-bar { grid-column: 1 / -1; height: 8px; border-radius: 4px; background: var(--soft); overflow: hidden; }
.step-bar > span { display: block; height: 100%; border-radius: 4px; background: var(--accent); }
.message-fleet { align-self: flex-start; max-width: 88%; padding: 14px 18px; border: 1px solid var(--border); border-left: 3px solid var(--accent); background: var(--panel-2); border-radius: 16px; }
.pending { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.message-pending { position: relative; align-self: flex-end; max-width: 88%; padding: 10px 34px 10px 16px; border: 1px dashed var(--border-2); border-radius: 16px; color: var(--muted); font-size: 13px; }
.message-pending.pending-fleet { align-self: flex-start; }
.message-pending .message-label { margin-bottom: 4px; }
.pending-state { font-weight: 400; }
.message-pending pre { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.pending-dismiss { position: absolute; top: 4px; right: 4px; min-width: 28px; min-height: 28px; padding: 0; border: 0; background: transparent; color: var(--muted-3); font-size: 11px; }
.pending-dismiss:hover { color: var(--text); }
@media (pointer: coarse) { .message-pending { padding-right: 50px; } .message-pending .pending-dismiss { top: 0; right: 0; min-width: 44px; min-height: 44px; } }
.message-time { margin-left: 8px; font-weight: 400; color: var(--muted-3); cursor: default; }
.message > pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.message-terminal pre { font: 12px/1.6 var(--mono); }
.empty { text-align: center; color: var(--muted-3); padding: 36px 16px; font-size: 13px; }
.empty-symbol { display: block; color: var(--accent); font-size: 36px; margin: 24px 0 16px; }
.empty h2 { color: var(--strong); font-size: 24px; font-weight: 500; }
.empty p { max-width: 380px; margin: auto; line-height: 1.7; }
/* The same turning ring as the "Working…" indicator (#185), larger, so starting reads as activity. */
.starting-mark { display: block; width: 28px; height: 28px; box-sizing: border-box; margin: 24px auto 16px; border: 3px solid var(--border-2); border-top-color: var(--accent); border-radius: 50%; animation: starting-turn 1s linear infinite; }
@keyframes starting-turn { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .starting-mark { animation: none; border-color: var(--accent); } }
.jump-latest { position: absolute; bottom: 16px; left: 50%; transform: translateX(-50%); border-radius: 20px; padding: 7px 14px; font-size: 12px; box-shadow: 0 4px 16px var(--shadow-md); }
.find-current { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 12px; }
/* The find row (#712): the composer's tokens (style.css), so its controls are drawn and hit like the
   composer's and the bar's: 26 px drawn and 24 px hit with a pointer, 32 drawn and 44 hit by touch. */
.conversation-find { position: absolute; z-index: 5; right: 16px; bottom: 12px; display: flex; align-items: center; gap: var(--composer-gap);
  width: min(420px, calc(100% - 32px)); box-sizing: border-box; padding: 6px 6px 6px 10px; background: var(--panel); border: 1px solid var(--border-3);
  border-radius: 12px; box-shadow: 0 8px 28px var(--shadow-lg); }
.conversation-find input { flex: 1 1 auto; min-width: 0; height: var(--composer-target); box-sizing: border-box; padding: 0 8px; font-size: 13px; }
.find-count { flex: none; min-width: 5ch; color: var(--muted-3); font-size: 12px; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.find-btn { position: relative; flex: none; display: grid; place-items: center; width: var(--composer-target); height: var(--composer-target); padding: 0; border-radius: 9px; }
.find-btn::before { content: ''; position: absolute; inset: min(-1px, calc((var(--composer-target) - var(--composer-hit)) / 2 - 1px)) calc(var(--composer-gap) / -2 - 1px); }
/* The space the row takes at the bottom, with its margin. A token of its own: the composer tokens
   are set on the row, not on the timeline or Jump to latest, and an undefined one in a calc()
   dropped the whole declaration, leaving the newest match under the row. */
.finding { --find-reach: 56px; }
/* Jump to latest stands above the find row rather than under it. */
.finding .jump-latest { bottom: calc(var(--find-reach) + 8px); }
/* The newest match, and the last lines, can scroll clear of the row. */
.finding .timeline { padding-bottom: calc(var(--find-reach) + 16px); }
@media (pointer: coarse) {
  .work-group > summary { min-height: 44px; line-height: 40px; }
  .task-group > summary { min-height: 44px; }
  .finding { --find-reach: 72px; }
  .conversation-find input { height: var(--composer-hit); }
  .find-btn { min-width: calc(var(--composer-hit) - var(--composer-gap)); }
}
@media(max-width: 640px) {
  .timeline { padding-inline: 16px; }
  .conversation-find { left: 8px; right: 8px; bottom: 8px; width: auto; }
}
</style>
