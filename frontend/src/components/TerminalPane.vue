<script setup>
import { parseActivityFrame, parseInputFrame, parseHandoverFrame, parsePersistenceFrame } from '../lib/agent-activity.js'
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { api, getSharedTranscript, sharedTerminalUrl, shellUrl, terminalUrl } from '../api.js'
import { limitHandshake } from '../lib/handshake.js'
import { reconnectDelay, watchResume } from '../lib/reconnect.js'
import { filePrompt, pastedFile } from '../lib/file-prompt.js'
import { SUBMIT_ENTER_DELAY_MS } from '../lib/terminal-input.js'
import { FILE_PASTE_NOTICE, attachTerminalClipboard } from '../lib/terminal-clipboard.js'
import { terminalAttachmentPaths, terminalSafeFile, uploadAttachmentFiles } from '../lib/attachments.js'
import { readPromptSuggestion } from '../lib/prompt-suggestion.js'
import { withDialog } from '../lib/cli-approval.js'
import { detectMenu, sameMenu } from '../lib/cli-menu.js'
import { activeTheme, TERMINAL_MIN_CONTRAST, terminalTheme } from '../lib/theme.js'

const props = defineProps({ session: Object, kind: { type: String, default: 'agent' }, active: { type: Boolean, default: true }, readonly: { type: Boolean, default: false }, sharedToken: { type: String, default: null } })
const emit = defineEmits(['status', 'menu', 'activity', 'suggestion', 'persistence', 'handover', 'leave'])
const host = ref(null)
const leaveHint = useId()
// The way out with the keyboard: Tab and Escape belong to the program in the terminal. None of the five
// CLIs binds F6. Rejected: Ctrl+Shift+Escape, which opens the task manager on Windows and never
// gets here. Only the plain key; with a modifier it still reaches the program.
function onLeaveKey(event) {
  if (event.key !== 'F6' || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat) emit('leave')
}
const pasteNotice = ref('')
let pasteNoticeTimer
let term, fit, clipboard, ws, ro, reconnectTimer
let disposed = false
let inputRegistered = false
let connectionGeneration = 0
let fitFrame = 0
let lastWorkspace = true
let lastSentCols = 0
let lastSentRows = 0
let cancelSubmission
// Set while a message with files is on its way: `typed` ends it when the person types meanwhile,
// `redrawn` looks at the prompt as soon as the CLI has drawn.
let fileSubmission
let reconnectAttempt = 0
// Set once this pane has shown output for the session; see onopen.
let hasConnected = false
let stopResumeWatch

const isLive = computed(() => props.kind === 'shell' || ['Running', 'Pending'].includes(props.session?.phase))
const canSend = computed(() => isLive.value && !props.readonly)

function send(value) {
  if (canSend.value && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value))
}

// Each attachment path is a bracketed paste of its own: the CLIs recognise a pasted image path
// only when it is the whole paste. The gap lets the CLI turn one into "[Image #n]" before the next
// paste arrives.
const PATH_PASTE_GAP_MS = 150
// Cursor has no verified prompt layout. Keep its best-effort path and allow
// more time for image decoding without treating a timer as a receipt.
const UNVERIFIED_FILE_GAP_MS = 1200
// Bracketed paste preserves multiline prompts as one edit instead of executing each line.
// Strip terminal controls from pasted text so it cannot close its own paste envelope.
function bracketed(text) {
  return '\x1b[200~' + String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '') + '\x1b[201~'
}

// Whether the runtime of this connection answers a guarded input, and who waits for that answer. It can be
// typing a message of its own for ten seconds first.
let inputGuards = false, inputAnswer, legacyDialog = false
const GUARD_TIMEOUT_MS = 13_000

// Writes the pastes one after another on this pane's connection, then Enter when `submit` is
// set. A connection that changes in between ends the sequence: what was already written stays in
// the CLI's input box, and the error says to look there.
function writePastes(pieces, submit, files = 0) {
  const verify = files > 0 && ['Claude', 'Codex', 'OpenCode', 'OpenClaw'].includes(props.session.agent)
  const socket = ws
  const generation = connectionGeneration
  // retryable: nothing was written, so the composer may send the same text again later.
  if (!canSend.value || socket?.readyState !== WebSocket.OPEN || cancelSubmission)
    return Promise.reject(Object.assign(new Error('Agent is disconnected. Your draft is still here.'), { retryable: true }))
  return new Promise((resolve, reject) => {
    let timer
    const finish = error => {
      clearTimeout(timer)
      cancelSubmission = undefined
      fileSubmission = undefined
      inputAnswer = undefined
      if (error) reject(error)
      else resolve()
    }
    cancelSubmission = () => finish(new Error('Connection changed. Check the agent terminal before retrying your draft.'))
    const unavailable = () => generation !== connectionGeneration || socket !== ws ||
      !canSend.value || socket.readyState !== WebSocket.OPEN
    const notSent = occupied => finish(Object.assign(new Error(occupied
      ? "Not sent. The agent's input box in the terminal already has text or a file. Send or clear it there first."
      : "Not sent. The agent's input is not ready. Your draft and files are still here."), { retryable: true, inputBlocked: true }))
    const uncertain = () => finish(new Error('The file may still be in the input box. Check the agent terminal before retrying. Your draft and files are still here.'))
    // Their Enter and ours would otherwise both go out.
    if (files) fileSubmission = { typed: uncertain }
    // An image can take seconds to decode. A timeout only returns control to the
    // person: Enter may already have reached the CLI and must never be retried.
    const waitFor = (ready, next, submitted = false) => {
      const deadline = Date.now() + 15000
      const check = () => {
        clearTimeout(timer)
        if (unavailable()) return cancelSubmission?.()
        // A fast turn can open a menu before the first check. A cleared
        // prompt can finish the send, but a menu must never receive a key.
        if (!submitted && readMenu()) return uncertain()
        if (ready(filePrompt(term, props.session.agent))) {
          fileSubmission.redrawn = undefined
          return next()
        }
        if (Date.now() >= deadline) return uncertain()
        timer = setTimeout(check, 50)
      }
      timer = setTimeout(check, PATH_PASTE_GAP_MS)
      // After Enter the prompt may be empty for a moment only, before somebody types again.
      if (submitted) fileSubmission.redrawn = check
    }
    // Our own check can be a moment old when a key arrives. A runtime that can checks again and writes in
    // one step (#1032); one that cannot takes the key as before.
    const write = (data, refused, next) => {
      if (!inputGuards) {
        socket.send(JSON.stringify({ type: 'input', data }))
        return next()
      }
      timer = setTimeout(uncertainText, GUARD_TIMEOUT_MS)
      inputAnswer = accepted => {
        inputAnswer = undefined
        clearTimeout(timer)
        if (accepted) next()
        else refused()
      }
      socket.send(JSON.stringify({ type: 'input', data, guard: true }))
    }
    const uncertainText = () => files ? uncertain()
      : finish(new Error('Your message may still be in the input box: the agent is asking something. Check the agent terminal before you send it again. Your draft is still here.'))
    const dialogOpen = () => finish(Object.assign(new Error('Not sent. The agent is asking something in the terminal. Answer it there first; your draft is still here.'), { retryable: true, inputBlocked: true }))
    const step = index => {
      if (unavailable()) return cancelSubmission?.()
      try {
        // Read now: the menu the Workspace knows is up to 150 ms old, and Enter would choose in it.
        if (!inputGuards && (legacyDialog || readMenu())) return index ? uncertainText() : dialogOpen()
        if (files && readMenu()) return index ? uncertain() : notSent(false)
        if (index === pieces.length) {
          if (verify && !filePrompt(term, props.session.agent)) return uncertain()
          const submitted = () => {
            // What is typed from here on is the person's next message.
            if (files) fileSubmission.typed = undefined
            if (verify) return waitFor(prompt => prompt === '', finish, true)
            return finish()
          }
          return submit ? write('\r', uncertainText, submitted) : submitted()
        }
        const checkFile = verify && index < files
        const before = checkFile && filePrompt(term, props.session.agent)
        if (checkFile && index === 0 && before !== '') return notSent(!!before)
        if (checkFile && before == null) return uncertain()
        // Two ordinary paths would otherwise run together. Keep each image in its own paste.
        const needsSpace = checkFile && before && !/\[Image#?\d+\]$/.test(before)
        const paste = () => write(bracketed(pieces[index]), index ? uncertainText : dialogOpen, () => {
          if (checkFile) return waitFor(prompt => pastedFile(before, prompt, pieces[index]), () => step(index + 1))
          const last = index === pieces.length - 1
          if (last && !submit) return finish()
          const delay = index < files ? UNVERIFIED_FILE_GAP_MS : last ? SUBMIT_ENTER_DELAY_MS : PATH_PASTE_GAP_MS
          timer = setTimeout(() => step(index + 1), delay)
        })
        if (needsSpace) write(' ', uncertainText, paste)
        else paste()
      } catch (error) { finish(error) }
    }
    step(0)
  })
}

// Reuse this pane's connection: a second terminal client could resize the same PTY
// and two independently reconnecting clients could submit to different generations.
// `paths` are attachments the session agent materialized (#148); they go first, so the text
// follows the CLI's "[Image #n]" markers in its input box.
function submitMessage(text, { paths = [] } = {}) {
  const value = String(text)
  if (!value.trim() && !paths.length) return Promise.reject(new Error('Enter a message.'))
  const pieces = [...paths, ...(value.trim() ? [paths.length ? ' ' + value : value] : [])]
  // OpenCode takes a prompt that is one path for a command: "No matching items", and Enter does nothing.
  if (!value.trim() && props.session.agent === 'OpenCode') pieces.push(' ')
  return writePastes(pieces, true, paths.length)
}

// An image pasted into the agent terminal: uploaded, materialized by the session agent, and its
// path pasted into the CLI's input box without Enter — the person adds their words and sends it,
// as after pasting an image into the CLI on their own machine.
const canPasteFiles = computed(() => props.kind === 'agent' && canSend.value && !props.sharedToken)
async function pasteFilesIntoAgent(files) {
  if (!canPasteFiles.value) return showPasteNotice(FILE_PASTE_NOTICE)
  const sessionId = props.session.id
  const now = new Date()
  showPasteNotice(files.length === 1 ? 'Attaching the pasted file…' : `Attaching ${files.length} pasted files…`)
  try {
    const ids = await uploadAttachmentFiles({ sessionId, api, files: files.map((file, index) => terminalSafeFile(file, { pasted: true, now, index })) })
    const paths = await terminalAttachmentPaths(api, sessionId, ids)
    if (disposed || sessionId !== props.session.id) return
    await writePastes(paths, false)
    showPasteNotice('Attached to the agent\'s input. Add your message and press Enter.')
  } catch (error) {
    if (!disposed) showPasteNotice(error?.message || 'The pasted file could not be attached.')
  }
}

function interruptAgent() {
  // A raw Ctrl+C can quit OpenCode. Only Stop should cancel our pending paste's Enter.
  interruptQueue(true)
}
function interruptQueue(stop = false) {
  if (!canSend.value || ws?.readyState !== WebSocket.OPEN) throw new Error('Agent is disconnected')
  if (stop) cancelSubmission?.()
  ws.send(JSON.stringify({ type: 'interrupt', ...(stop && { stop: true }) }))
}
defineExpose({ submitMessage, interruptAgent, interruptQueue, sendKeys, attachFiles: pasteFilesIntoAgent, canAttachFiles: canPasteFiles })

function showPasteNotice(text) {
  pasteNotice.value = text
  clearTimeout(pasteNoticeTimer)
  pasteNoticeTimer = setTimeout(() => { pasteNotice.value = '' }, 5000)
}


function resize(force = false) {
  if (!term) return
  if (props.kind === 'agent' && (!props.active || document.hidden)) {
    if (lastWorkspace) return
    lastWorkspace = true
    // Older runtimes ignore a visibility-only frame. Give them a fallback
    // size only when leaving a small grid, never on a fresh Workspace.
    send(lastSentCols < 80 || lastSentRows < 24
      ? { type: 'resize', cols: 80, rows: 24, workspace: true }
      : { type: 'terminal-hidden' })
    return
  }
  if (!force && !lastWorkspace && term.cols === lastSentCols && term.rows === lastSentRows) return
  lastWorkspace = false
  lastSentCols = term.cols
  lastSentRows = term.rows
  send({ type: 'resize', cols: term.cols, rows: term.rows })
}

function visibilityChanged() {
  if (props.active && !document.hidden) scheduleFit()
  else if (props.kind === 'agent') resize()
}

function fitNow() {
  if (disposed || !term || !fit || !host.value) return
  // Hidden panes (v-show) report a zero-size host; fitting there collapses the grid.
  if (!host.value.clientWidth || !host.value.clientHeight) return
  const dims = fit.proposeDimensions?.()
  if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return
  const cols = Math.max(2, dims.cols)
  const rows = Math.max(1, dims.rows)
  if (cols !== term.cols || rows !== term.rows) {
    term.resize(cols, rows)
  }
  resize()
}

function scheduleFit() {
  if (fitFrame) return
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0
    fitNow()
  })
}

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = undefined
}

// The agent CLI's own interactive screens (#112), read off the screen this pane holds. Checked
// at most once per settling interval: a TUI draws a menu in several writes. Restarting the
// timer on every write would keep a dismissed menu alive while the CLI animates or streams.
const MENU_SETTLE_MS = 150
let menuTimer
let lastMenu = null
let lastSuggestion = ''
function reportSuggestion(value) {
  if (value === lastSuggestion) return
  lastSuggestion = value
  emit('suggestion', value)
}
function scheduleMenuCheck() {
  if (props.kind !== 'agent') return
  if (menuTimer) return
  menuTimer = setTimeout(() => {
    menuTimer = undefined
    checkMenu()
  }, MENU_SETTLE_MS)
}
function readMenu() {
  if (!isLive.value || !ws) return null
  const buffer = term.buffer.active
  const lines = [], wrapped = []
  // baseY is the top of the live screen; viewportY would follow a person scrolling back.
  for (let y = 0; y < term.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y)
    lines.push(line?.translateToString(true) ?? '')
    wrapped.push(Boolean(line?.isWrapped))
  }
  return withDialog(detectMenu(lines), lines, { cols: term.cols, wrapped })
}
function checkMenu() {
  if (disposed || !term) return
  const menu = readMenu()
  reportMenu(menu)
  reportSuggestion(isLive.value && ws && !menu ? readPromptSuggestion(props.session.agent, term) : '')
}
function reportMenu(menu) {
  if (sameMenu(menu, lastMenu)) return
  lastMenu = menu
  emit('menu', menu)
}

// Keys for the CLI as a person would press them, one message each with a short gap: a TUI that
// handles one key per read would otherwise see only the first of several sent together.
const KEY_GAP_MS = 40
// `menu` tells the runtime that they go to the menu on the screen and leave nothing in the prompt: a reply from a chat
// is not typed after keys that may have left a draft there (#1210). Not so for the row of keys a person presses.
function sendKeys(keys, { menu = true } = {}) {
  const socket = ws
  if (!canSend.value || socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Agent is disconnected'))
  fileSubmission?.typed?.()
  return keys.reduce((previous, key, index) => previous.then(() => new Promise((resolve, reject) => {
    const write = () => {
      if (socket !== ws || socket.readyState !== WebSocket.OPEN) return reject(new Error('Agent is disconnected'))
      socket.send(JSON.stringify({ type: 'input', data: key, ...(menu && { menu: true }) }))
      resolve()
    }
    if (index === 0) write()
    else setTimeout(write, KEY_GAP_MS)
  })), Promise.resolve())
}

function closeSocket() {
  cancelSubmission?.()
  reportMenu(null)
  reportSuggestion('')
  connectionGeneration += 1
  clearReconnect()
  const socket = ws
  ws = undefined
  if (socket) {
    socket.onclose = null
    socket.onmessage = null
    socket.onerror = null
    socket.onopen = null
    socket.close()
  }
}

// xterm also reports focus, the mouse and answers to the CLI's queries here. Nobody typed those.
const TERMINAL_REPLY = /^\x1b(?:\[(?:[IO]|M|<[\d;]+[Mm]|[?>]?[\d;]*(?:[cnR]|\$y))|[\]P][\s\S])/
function enableInput() {
  if (!inputRegistered && canSend.value && term) {
    inputRegistered = true
    term.onData(data => {
      if (!TERMINAL_REPLY.test(data)) fileSubmission?.typed?.()
      send({ type: 'input', data })
    })
  }
}

function scheduleReconnect() {
  clearReconnect()
  if (disposed || !isLive.value) return
  reconnectTimer = setTimeout(connect, reconnectDelay(reconnectAttempt++))
}

async function connect() {
  if (disposed || !isLive.value) return
  clearReconnect()
  const generation = ++connectionGeneration
  const sessionId = props.session.id
  let url
  try {
    url = props.sharedToken
      ? sharedTerminalUrl(props.sharedToken)
      : await (props.kind === 'shell' ? shellUrl(sessionId) : terminalUrl(sessionId))
  } catch {
    // The url needs a fresh access token, and fetching one fails while the network or the
    // identity provider is away. Unhandled, that ended the retries for good and the pane said
    // "disconnected" until a reload.
    if (!disposed && generation === connectionGeneration && sessionId === props.session.id) {
      emit('status', 'disconnected')
      scheduleReconnect()
    }
    return
  }
  if (disposed || generation !== connectionGeneration || sessionId !== props.session.id) return

  if (props.kind === 'agent' && !canSend.value) {
    const activityUrl = new URL(url, window.location.href)
    activityUrl.searchParams.set('activity', '1')
    url = activityUrl.toString()
  }
  const socket = new WebSocket(url)
  ws = socket
  inputGuards = false
  legacyDialog = false
  limitHandshake(socket)
  if (term) term.options.convertEol = false
  socket.onopen = () => {
    if (disposed || ws !== socket) return
    reconnectAttempt = 0
    // The agent replays its scrollback to every socket that attaches. Written on top of what a
    // previous socket already drew, a reconnect repeated the whole history in the pane.
    if (hasConnected && props.kind === 'agent') term?.reset()
    hasConnected = true
    emit('status', 'connected')
    if (props.kind === 'agent') socket.send(JSON.stringify({ type: 'subscribe', channel: 'activity' }))
    resize(true)
  }
  socket.onmessage = event => {
    if (disposed || ws !== socket) return
    const persistence = props.kind === 'agent' && parsePersistenceFrame(event.data)
    if (persistence) { emit('persistence', persistence); return }
    const handover = props.kind === 'agent' && parseHandoverFrame(event.data)
    if (handover) { emit('handover', handover); return }
    const input = props.kind === 'agent' && parseInputFrame(event.data)
    if (input) { inputAnswer?.(input.accepted); return }
    const activity = props.kind === 'agent' && parseActivityFrame(event.data)
    if (activity) {
      inputGuards = Number.isInteger(activity.guard)
      legacyDialog = activity.state === 'waiting' || (activity.state === 'unknown' && !activity.ready)
      if (activity.state === 'working') reportSuggestion('')
      emit('activity', activity)
      return
    }
    if (term) term.write(typeof event.data === 'string' ? event.data : new Uint8Array(event.data), () => {
      scheduleMenuCheck()
      fileSubmission?.redrawn?.()
    })
  }
  socket.onclose = () => {
    if (disposed || ws !== socket) return
    cancelSubmission?.()
    ws = undefined
    reportMenu(null)
    reportSuggestion('')
    emit('activity', { state: 'unknown', source: 'hooks' })
    emit('status', 'disconnected')
    scheduleReconnect()
  }
  socket.onerror = () => {
    if (!disposed && ws === socket) emit('status', 'error')
  }
}

async function transcript() {
  const sessionId = props.session.id
  emit('status', 'history')
  const text = props.sharedToken ? await getSharedTranscript(props.sharedToken) : await api.getTranscript(sessionId)
  if (disposed || sessionId !== props.session.id || !term) return
  // The saved transcript comes back with control sequences stripped, carriage returns
  // included, so its lines end in a bare "\n". xterm moves the cursor down but not back on
  // a bare line feed, and the replay rendered as a staircase. Only for the replay: a live
  // PTY sends its own "\r\n", and converting there would alter raw-mode output.
  term.options.convertEol = true
  term.write(text || '\r\n[no saved transcript]\r\n')
}

// The tab is back, or the network is (lib/reconnect.js). A pane waiting out its retry timer
// tries now; a socket that only looks open is replaced when the event says it cannot be trusted.
// One still in its handshake is left alone: limitHandshake already bounds it.
function onResume({ stale }) {
  if (disposed || !isLive.value) return
  const state = ws?.readyState
  if (state === 0) return
  if (state === 1 && !stale) return
  reconnectAttempt = 0
  if (state === 1) closeSocket()
  connect()
}

function reconnectForCurrentSession() {
  closeSocket()
  reconnectAttempt = 0
  hasConnected = false
  term?.clear?.()
  if (isLive.value) {
    enableInput()
    connect()
  } else {
    transcript()
  }
}

onMounted(() => {
  document.addEventListener('visibilitychange', visibilityChanged)
  term = new Terminal({ fontFamily: "'JetBrains Mono', monospace", fontSize: 13, cursorBlink: canSend.value, disableStdin: !canSend.value, theme: terminalTheme(), minimumContrastRatio: TERMINAL_MIN_CONTRAST })
  fit = new FitAddon()
  term.loadAddon(fit)
  // A shared link's viewer did not start the session, so its output may not write their clipboard.
  clipboard = attachTerminalClipboard(term, { allowOsc52: !props.sharedToken, host: host.value, notify: showPasteNotice,
    pasteFiles: props.kind === 'agent' ? pasteFilesIntoAgent : undefined })
  term.open(host.value)
  term.textarea?.setAttribute('aria-describedby', leaveHint)
  fitNow()
  ro = new ResizeObserver(scheduleFit)
  ro.observe(host.value)
  stopResumeWatch = watchResume(onResume)
  if (isLive.value) {
    enableInput()
    connect()
  } else {
    transcript()
  }
})

watch(() => props.session.id, reconnectForCurrentSession)
watch(isLive, (live, wasLive) => {
  if (term) {
    term.options.disableStdin = !canSend.value
    term.options.cursorBlink = canSend.value
  }
  if (live && !wasLive) {
    enableInput()
    connect()
  } else if (!live && wasLive) {
    closeSocket()
  }
})
watch(() => props.readonly, () => {
  if (term) term.options.disableStdin = !canSend.value
  enableInput()
})
watch(() => props.active, visibilityChanged)

// A theme switch repaints the open terminal in place; the scrollback stays.
watch(activeTheme, () => { if (term) term.options.theme = terminalTheme() })
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', visibilityChanged)
  disposed = true
  stopResumeWatch?.()
  clearTimeout(menuTimer)
  closeSocket()
  if (fitFrame) {
    cancelAnimationFrame(fitFrame)
    fitFrame = 0
  }
  ro?.disconnect()
  ro = undefined
  clipboard?.dispose()
  clipboard = undefined
  clearTimeout(pasteNoticeTimer)
  term?.dispose()
  term = undefined
  fit = undefined
})
</script>
<template><div class="pane"><div ref="host" class="term" @keydown.capture="onLeaveKey"></div><span :id="leaveHint" hidden>Press F6 to go to the session controls.</span><div v-if="pasteNotice" class="paste-notice" role="status" data-paste-notice>{{ pasteNotice }}</div></div></template>
<style scoped>.pane { position: relative; flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--term-bg); } 
/* content-box: the fit addon takes this box's computed size for rows and columns, and with the padding in it
   the last row and column were cut. */
.term { box-sizing: content-box; flex: 1; min-height: 0; padding: 10px 12px; overflow: hidden; } .paste-notice { position: absolute; top: 10px; right: 16px; max-width: min(420px, calc(100% - 32px)); padding: 8px 12px; background: var(--bg); color: var(--text); border: 1px solid var(--border-2); border-radius: var(--radius); font-size: 13px; }</style>
