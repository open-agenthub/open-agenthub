'use strict';
const mcpEntries = require('./mcp-entries');
const projectSettings = require('./project-settings');
const crypto = require('node:crypto');
const { createWorkspaceDiff } = require('./workspace-diff');
const { listSlashCommands } = require('./slash-commands');
const { createModelCatalog, MODEL_ID } = require('./model-catalog');
const { detectMenu } = require('./cli-menu');
const { openDialog } = require('./input-guard');
const { switchModel, renderLines, ModelSwitchError, RENDER_BYTES: MODEL_SWITCH_RENDER_BYTES } = require('./model-switch');
const { slimRecord } = require('./transcript-records');

const { loadDriver, validateDriver } = require('./driver-contract');
const { assertTaskIsText } = require('./prompt-argument');
const { startLine } = require('./start-line');
const { LocalFileStore, LocalFileError } = require('../files/local-store');
const { AttachmentMaterializer } = require('../files/materialize');
const credentials = require('./credential-install');
const { injectTerminalInput, formatFleetMessage, INTERRUPT_PAUSE_MS, ESCAPE } = require('./terminal-inject');
const { typedMessage, typedReply } = require('./typed-text');
const { createNextTurnDelivery, renderScreen, isTerminalReply, IDLE_QUIET_MS } = require('./next-turn');
const { createStallWatch, stallSettings, CHECK_MS: STALL_CHECK_MS } = require('./stall-watch');
const { createWorkReport, REPORT_MS: WORK_REPORT_MS, SEND_TIMEOUT_MS: WORK_SEND_TIMEOUT_MS } = require('./work-report');
// How long a typed handover may take to appear in the CLI's transcript. Both CLIs write the
// user turn when it is submitted, before the model answers.
const HANDOVER_VERIFY_MS = 10_000;
const { createContextClear } = require('./context-clear');
const { createLimitDetector, stripAnsi, toIso } = require('./limit-detector');
const { signatureScript, archiveScript, uploadArgs, stateExcludes } = require('./state-archive');
const { createSecretMask } = require('./secret-mask');
const reminderTurn = require('./reminder-turn');
const { normalizeApproval, maskApproval } = require('./agent-approvals');
const { isPassingStatus } = require('./hub-wait');
const { createRequestWatch, startOf } = require('./request-watch');
const { normalizeQuestions, wholeQuestions, maskQuestions } = require('./agent-questions');
const { createSignInPrivacy } = require('./sign-in-privacy');
const gitIdentity = require('./git-identity');

// The scrollback window, in characters. The hub stores and pages exactly this much
// (ScrollbackLimits.MaxChars in backend/Services); the two have to agree, or a resume seeded
// from the hub's copy comes back shorter than what this process uploaded.
const MAX_BUFFER = 1_000_000;
// The newest part of the transcript that is kept as the session's readable history: what goes to
// object storage, and what the hub reads (AgentHub:HistoryMaxMiB, TranscriptTail in the
// backend). The file the CLI resumes from is never cut (#620, docs/transcripts.md).
const DEFAULT_HISTORY_MAX_BYTES = 8 * 1024 * 1024;
// The first line of a copy cut to the window, so that the hub can say earlier turns are gone
// (TranscriptTail.TrimmedLine in the backend; the parsers ignore its type).
const TRIMMED_LINE = '{"type":"agenthub_history_trimmed"}\n';
function historyMaxBytes(value) {
  const bytes = Number(value);
  return Number.isInteger(bytes) && bytes >= 1024 * 1024 && bytes <= 64 * 1024 * 1024 ? bytes : DEFAULT_HISTORY_MAX_BYTES;
}
// How long a model switch waits for the safe point it was found at to be taken (#478).
const MODEL_SWITCH_START_MS = 5_000;
// The question an open dialog shows in the sidebar's tooltip (#361): one line, not the whole
// question tool input, which the session list would carry on every poll. The hub shortens it
// further, to 200 characters.
const DIALOG_TITLE_MAX = 4000;
// How long a stopped agent gets to exit on its own before the restart forces it; long enough
// for a CLI to flush its session file, short enough that a wedged one does not stall the swap.
const RESTART_KILL_GRACE_MS = 8_000;
// How many 30s persistence ticks pass between two state archives. Scrollback and transcript are
// small and go up on every tick; the state directory is tens of megabytes to compress, and a
// resume needs it only as recent as the last turn. Two minutes bounds what a pod that dies
// without its SIGTERM loses, at a quarter of the compression (docs/state-archive.md).
const STATE_ARCHIVE_EVERY_TICKS = 4;
// Where an entrypoint records the pid of its credential watcher, and how long the server waits
// for that watcher's last upload: a little over the watcher's own 5s flush bound.
const DEFAULT_WATCHER_PIDFILE = '/tmp/agenthub-auth-watcher.pid';
const WATCHER_FLUSH_WAIT_MS = 6_000;
const WATCHER_POLL_MS = 100;
// Protocol chatter that the chat UI only needs live, never on replay.
const TRANSIENT_CHAT_EVENTS = new Set(['stream_event', 'control_response', 'control_request']);
// A fleet message as the hub posts it: a 4000-character body plus a few fields.
const MAX_MESSAGE_BYTES = 64 * 1024;
// How long after its last poll the provider's in-process mod counts as alive. It polls every 3 s; a
// window of five polls survives a slow turn without handing a message to a mod that is gone.
const MOD_HEARTBEAT_TTL_MS = 15_000;
// How long a priority message waits for the mod to say what became of it: two poll periods of
// three seconds, inside the 15 s the hub waits for this answer (docs/priority-messages.md).
const MOD_ACK_MS = 7_000;
// A mod's limit report: kind, percent, reset time — small by construction.
const MAX_LIMIT_REPORT_BYTES = 4 * 1024;
const MAX_MOD_ACK_BYTES = 16 * 1024;
// A turn report can carry a question tool's input (agent-questions.js bounds it to about 200 KB).
const MAX_TURN_REPORT_BYTES = 256 * 1024;
// Approvals waiting at once: parallel subagents each hold one, and every frame carries them all.
const MAX_PENDING_APPROVALS = 8;
// A waiting hook looks at least once a minute and says so each time the hub is still away.
const APPROVAL_WATCH_MS = 150_000;
// How long a restarted TUI gets to draw its prompt box before a message held back during the
// restart is typed into it. Text written earlier lands in a terminal nothing reads yet.
const RESTART_INPUT_DELAY_MS = 3_000;
// How many 30s persistence ticks pass between two refreshes of the presigned upload urls: six
// hours, half of the twelve the hub signs them for, so one failed refresh still leaves time
// for the next before the old urls stop working.
const URL_REFRESH_EVERY_TICKS = 720;
// The most transcript one GET /agenthub/transcript returns. A first read of a long session
// takes a few of these; the hub asks again from where the last one stopped.
const MAX_TRANSCRIPT_CHUNK = 8 * 1024 * 1024;
// The longest single transcript record the route reads in full to send a slimmed copy (#452).
// Parsing it costs a few times its size in memory, once per follower; a longer one is passed
// over so the cursor still moves.
const MAX_OVERSIZED_RECORD = 32 * 1024 * 1024;
// A POST /agenthub/attachments body: at most five 32-character file ids.
const MAX_ATTACHMENT_REQUEST_BYTES = 4 * 1024;
// What a path typed into a CLI's input box may contain. The CLIs recognise a pasted image path
// only as the whole paste, and a space or quote would need each CLI's own escaping; the composer
// names its uploads within this set, so anything else is refused rather than half-recognised.
const TERMINAL_PATH = /^\/[A-Za-z0-9._/-]+$/;
// The longest reason a credential swap may carry into the scrollback.
const MAX_SWITCH_REASON_CHARS = 300;
// How often the skill library is pulled while the session runs. A minute is "shortly" for a
// skill another session just saved, and with the ETag an unchanged library is one 304.
const DEFAULT_SKILLS_SYNC_SECONDS = 60;

// How much of the agent's last output a failed exit's termination message quotes.
const EXIT_TAIL_CHARS = 4096;
const EXIT_REASON_LINES = 3;
const EXIT_REASON_CHARS = 600;

/**
 * A second, value-independent pass over what exitReason quotes. The masks before it only know the
 * values they have seen; a sign-in URL the detector missed or a token the CLI echoed is caught
 * here by shape. It errs towards removing too much: the reason only has to say what failed.
 */
function scrubExitText(text) {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[removed]@')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, '$1?[removed]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[removed]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_.-]+)/g, '[removed]')
    .replace(/\b((?:[a-z_-]*(?:token|secret|password|passwd|api[_-]?key|credential))\s*[=:]\s*)\S+/gi, '$1[removed]')
    .replace(/\b((?:[a-z_-]*(?:code|state))=)\S+/gi, '$1[removed]')
    // Device and paste codes. The sign-in filter only removes a code it saw drawn, and a CLI
    // that exits right after drawing one can beat it (a device token request answered 500,
    // #287), so these go by shape: XXXX-XXXX groups, 8+ capitals and digits, long opaque tokens.
    .replace(/\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+\b/g, '[removed]')
    .replace(/\b(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8,}\b/g, '[removed]')
    .replace(/[A-Za-z0-9_#-]{24,}/g, '[removed]');
}

/**
 * The termination message of an agent that exited non-zero (docs/session-startup-failures.md).
 * Without one Kubernetes has only the container's reason, so a run that failed on its login read
 * "agent start: Error" in the session list (#244). The CLI's last lines are what a person would
 * have read in the terminal: masked like the scrollback, control sequences removed, bounded.
 */
function exitReason(name, code, signal, output, mask = text => text) {
  const lines = scrubExitText(mask(stripAnsi(String(output || ''))).slice(-EXIT_TAIL_CHARS))
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '\n')
    .split('\n').map(line => line.trim()).filter(Boolean)
    // A line shaped like NAME=value is an environment dump, never the reason a CLI gives.
    .filter(line => !/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(line));
  const tail = lines.slice(-EXIT_REASON_LINES).join(' | ').slice(-EXIT_REASON_CHARS);
  return `${name} exited with code ${code}${signal ? `, signal ${signal}` : ''}` +
    (tail ? `: ${tail}` : ' without output.');
}

/** AGENTHUB_SKILLS_SYNC_SECONDS; 0 turns the live pull off and leaves only the one at start. */
function skillsSyncIntervalMs(env) {
  const raw = env.AGENTHUB_SKILLS_SYNC_SECONDS;
  const seconds = raw === undefined || raw === '' ? DEFAULT_SKILLS_SYNC_SECONDS : Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.max(10, seconds) * 1000;
}

const USAGE_COUNTS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'reasoningTokens', 'turns'];

function usageReportBody(totals) {
  const body = {};
  for (const key of USAGE_COUNTS) {
    const value = Number(totals[key]);
    body[key] = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  }
  const cost = totals.costUsd === null || totals.costUsd === undefined ? null : Number(totals.costUsd);
  body.costUsd = cost === null ? null : (Number.isFinite(cost) && cost > 0 ? cost : 0);
  return body;
}

function createCommonServer(options = {}) {
  const env = options.env || process.env;
  const driver = validateDriver(options.driver);
  const supplied = options.dependencies || {};
  const pty = supplied.pty || require('node-pty');
  const spawnProcess = supplied.spawn || require('node:child_process').spawn;
  const WebSocketServer = supplied.WebSocketServer || require('ws').WebSocketServer;
  const http = supplied.http || require('node:http');
  const execFile = supplied.execFile || require('node:child_process').execFile;
  const fs = supplied.fs || require('node:fs');
  const fetchImpl = supplied.fetch || fetch;
  const processLike = supplied.process || process;
  const setIntervalImpl = supplied.setInterval || setInterval;
  const clearIntervalImpl = supplied.clearInterval || clearInterval;
  const setTimeoutImpl = supplied.setTimeout || setTimeout;
  const clearTimeoutImpl = supplied.clearTimeout || clearTimeout;
  const now = supplied.now || Date.now;
  const fileStore = supplied.fileStore || new LocalFileStore({
    root: env.AGENTHUB_FILE_ROOT || '/workspace/.agenthub/files' });
  const attachmentMaterializer = supplied.attachmentMaterializer ||
    new AttachmentMaterializer({ env, fetch: fetchImpl, store: fileStore });
  const workspaceDiff = supplied.workspaceDiff || createWorkspaceDiff(env.AGENTHUB_WORKSPACE_ROOT || '/workspace');
  const secretMask = supplied.secretMask || createSecretMask({ env, fs, own: driver.secretValues });
  const installGitIdentity = supplied.installGitIdentity ||
    (payload => gitIdentity.install(payload, { setupCliAuth: require('node:path').join(__dirname, 'setup-cli-auth.sh') }));

  const signInPrivacy = createSignInPrivacy();

  const preparation = driver.prepare(env);
  // A completed replacement must resume its own native state. The legacy fresh fallback
  // could otherwise run the original source task against the replacement provider.
  const nativeResumeRequired = env.AGENTHUB_REQUIRE_NATIVE_RESUME === '1';
  if (nativeResumeRequired && (env.AGENTHUB_RESUME !== '1' || env.AGENTHUB_STATE_RESTORED !== '1')) {
    throw new Error('Native resume is required; saved conversation state was not restored. Restore the generation archive before retrying.');
  }
  const childEnv = preparation && preparation.childEnv;
  if (childEnv !== undefined && (!childEnv || typeof childEnv !== 'object' || Array.isArray(childEnv))) {
    throw new Error('Agent driver prepare childEnv must be an object');
  }
  // This scopes values to the provider PTY, not to the provider executable alone:
  // commands and tools launched by the provider inherit this environment. Code
  // running as the agent user is therefore inside the credential trust boundary.
  const agentEnv = childEnv === undefined ? env : { ...env, ...childEnv };
  // A credential that can be exchanged while this server runs is added at each start.
  const startEnv = () => typeof driver.startEnv === 'function' ? driver.startEnv(agentEnv) : agentEnv;

  const port = parseInt(env.AGENTHUB_PORT || '7681', 10);
  const mode = (env.AGENTHUB_MODE || 'interactive').toLowerCase();
  const hasRepo = env.AGENTHUB_HAS_REPO === '1';
  const callback = env.AGENTHUB_CALLBACK_URL || '';
  const token = env.AGENTHUB_CALLBACK_TOKEN || '';
  // Every run of a scheduled session has the same token. This tells the hub which run reports.
  const hubHeaders = { 'X-Agent-Token': token, ...(env.AGENTHUB_RUN_UID ? { 'X-Agent-Run': env.AGENTHUB_RUN_UID } : {}),
    // And which pod of it, so that the last report stops this pod's browser and no other.
    ...(env.AGENTHUB_POD_UID ? { 'X-Agent-Pod': env.AGENTHUB_POD_UID } : {}) };
  // Replaced by refreshArtifactUrls before they expire; the environment only holds the first set.
  let statePut = env.AGENTHUB_STATE_PUT_URL || '';
  let scrollPut = env.AGENTHUB_SCROLLBACK_PUT_URL || '';
  let transcriptPut = env.AGENTHUB_TRANSCRIPT_PUT_URL || '';
  const home = env.HOME || '/home/agent';
  const models = callback && token && driver.modelEvidence
    ? require('./reported-model').createModelReporter({
      agent: driver.name, files: fs.promises, home, env, mask: value => secretMask.mask(value),
      send: model => fetchImpl(callback + '/reported-model', {
        method: 'POST', headers: { ...hubHeaders, 'Content-Type': 'application/json',
          ...(env.AGENTHUB_MODEL_LAUNCH ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
        body: JSON.stringify({ model }), redirect: 'error', signal: AbortSignal.timeout(5000)
      }).then(response => response.ok || [401, 404].includes(response.status))
    }) : null;
  // Which MCP servers this start had to leave out, for the person to see (#1012). Sent once.
  const sendStartReport = (route, body) => mcpEntries.sendReport(body, report =>
    fetchImpl(callback + route, {
      method: 'POST', headers: { ...hubHeaders, 'Content-Type': 'application/json',
        ...(env.AGENTHUB_MODEL_LAUNCH ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
      body: JSON.stringify(report), redirect: 'error', signal: AbortSignal.timeout(5000)
    }).then(response => response.ok || [401, 404].includes(response.status)));
  const leftOut = mcpEntries.readReport(env);
  if (leftOut.length && callback && token) void sendStartReport('/mcp-report', { servers: leftOut });
  // Without this answer the person is told that the image may not know the choice.
  const settingsReport = projectSettings.startReport(env);
  if (settingsReport && callback && token) void sendStartReport('/repository-settings-report', settingsReport);
  const workdir = env.AGENTHUB_WORKDIR || (hasRepo ? '/workspace/repo' : '/workspace');
  const cwd = fs.existsSync(workdir) ? workdir : '/workspace';
  // The account's models, asked from the CLI with the agent's own environment (#461,
  // docs/design/model-discovery.md). agentEnv, not env: the key a driver moved out of the
  // server's environment is exactly what the probe CLI needs to answer for this account.
  const modelCatalog = supplied.modelCatalog || createModelCatalog({
    driver, env: agentEnv, home, cwd: home, fs, fetch: fetchImpl, spawn: spawnProcess, now,
    secretMask: text => { secretMask.refresh(); return secretMask.mask(text); } });

  const insecureStorage = env.AGENTHUB_S3_INSECURE === '1';
  const configuredFileMax = Number.parseInt(env.AGENTHUB_FILE_MAX_BYTES || '', 10);
  const fileMaxBytes = Number.isSafeInteger(configuredFileMax) && configuredFileMax > 0
    ? configuredFileMax : 50 * 1024 * 1024;

  let scrollback = '';
  let scrollbackDirectory = null;
  const clients = new Set();
  const providerShells = new Set();
  let stopId, finishStop;
  let exited = false;
  let term;
  let chat;
  let retriedFresh = false;
  let attemptedResume = false;
  let attemptOutput = '';
  let launchedAt = 0;
  let chatMode = false;
  let controlCounter = 0;
  let chatDelivery = Promise.resolve();
  let pendingChatDeliveries = 0;
  let outstandingRuntimeTurns = 0;
  const providerTargetRequest = env.AGENTHUB_PROVIDER_SWITCH_ID || '';
  let providerSourceRequest = null;
  let providerStopping = false, providerNativeStopped = false, providerStopPromise = null;
  const providerExitWaiters = new Set();
  let providerTargetReleased = false;
  let providerPromptUsed = false;
  let runtimeDraining = Boolean(providerTargetRequest);
  let promptSent = false;
  let firstLaunchedAt = 0;
  let transcriptFile = null;
  let conversationCleared = false;
  const conversationStateFile = require('node:path').join(home, driver.stateDir, 'agenthub-conversation.json');
  try {
    const saved = JSON.parse(fs.readFileSync(conversationStateFile, 'utf8'));
    transcriptFile = typeof saved.file === 'string' ? saved.file : null;
    conversationCleared = saved.cleared === true;
  } catch {}
  const conversationHistoryFile = require('node:path').join(home, driver.stateDir, 'agenthub-history.jsonl');
  try { if (fs.statSync(conversationHistoryFile).size > 0) conversationCleared = true; } catch {}
  const historyMax = historyMaxBytes(env.AGENTHUB_HISTORY_MAX_BYTES);
  // The last `max` bytes of a file from its first whole line, read without the rest: a long
  // session's file is hundreds of megabytes, and reading it whole on every 30-second upload held
  // it in memory twice. One byte early tells whether the cut fell on a line boundary.
  function readFileTail(file, max) {
    // One descriptor for the size and the read: a file swapped between a stat by name and the
    // read would be cut at the old size.
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const want = Math.min(size - (file === transcriptFile && size >= gapOffset ? gapOffset : 0), max + 1);
      const buffer = Buffer.alloc(want);
      let read = 0;
      while (read < want) {
        const count = fs.readSync(fd, buffer, read, want - read, size - want + read);
        if (count <= 0) break;
        read += count;
      }
      if (want <= max) return { text: buffer.subarray(0, read).toString('utf8'), cut: false };
      const newline = buffer.subarray(0, read).indexOf(10);
      return { text: newline < 0 ? '' : buffer.subarray(newline + 1, read).toString('utf8'), cut: true };
    } finally {
      fs.closeSync(fd);
    }
  }
  // History view plus transcript, bounded to `max`: the earlier conversations of a cleared
  // session come first, so they are what a long current one pushes out.
  function boundedTranscript(file, boundary, max) {
    const tail = readFileTail(file, max);
    return tail.cut ? tail.text : tailLines(boundary + tail.text, max);
  }
  // The copy for object storage: within the window, the trimmed line included, when it was cut.
  function storedTranscript(file, boundary) {
    const room = historyMax - TRIMMED_LINE.length;
    const tail = readFileTail(file, room);
    if (tail.cut) return TRIMMED_LINE + tail.text;
    const whole = boundary + tail.text;
    return Buffer.byteLength(whole) <= historyMax ? whole : TRIMMED_LINE + tailLines(whole, room);
  }
  function conversationHistory() {
    try { return fs.readFileSync(conversationHistoryFile, 'utf8').toString(); } catch { return ''; }
  }
  let transcriptAccepted = false;
  let transcriptUploaded = { size: -1, mtimeMs: -1 };
  // False while a resumed session's transcript may still be behind the hub's copy: until
  // catchUpTranscript has settled, the file is neither served to the hub nor uploaded over it.
  let historyGap = false, historyUnavailable = false, gapOffset = 0;
  if (conversationCleared) {
    try {
      const last = JSON.parse(conversationHistory().trimEnd().split('\n').at(-1));
      if (last.gap === true && Number.isSafeInteger(last.offset) && last.offset >= 0) {
        historyGap = true;
        gapOffset = last.offset;
      }
    } catch { /* Older history files need no offset. */ }
  }
  let transcriptCaughtUp = env.AGENTHUB_RESUME !== '1' || !callback;
  // Set while the agent is being stopped on purpose so that its exit starts it again instead
  // of ending the session: `{ text, subtype }`, the line the clients see and the agenthub event
  // the chat UI gets for it.
  let restartReason = null;
  // Fleet messages that arrived while the agent was restarting; handed to the new agent once it
  // is up, since the old PTY or pipe would have swallowed them (docs/account-limits.md).
  let deferredMessages = [];
  // The last size a client asked for, re-applied to a restarted PTY: the clients do not know
  // the terminal was replaced and would not send a resize until their own window changes.
  let lastSize = null;
  let persisting = false;
  let persistWaiters = null;
  // Starts at the interval so the first tick archives: a session that dies in its first two
  // minutes would otherwise leave nothing to resume from.
  let stateTicksSinceUpload = STATE_ARCHIVE_EVERY_TICKS - 1;
  let uploadedStateSignature = null;
  // Fleet messages waiting for the provider's in-process mod (docs/priority-messages.md), and when the
  // mod last showed itself. The token is minted by the entrypoint and shared with the CLI
  // process only, so nothing else on the pod's port can read the queue.
  const modToken = env.AGENTHUB_MOD_TOKEN || '';
  // Only a wake-up lives here. On a fresh process check for work left before restart.
  const modNextTurn = env.AGENTHUB_MOD_NEXT_TURN === '1' && mode === 'interactive' && env.AGENTHUB_UI_MODE !== 'chat' && !!modToken;
  let modPending = modNextTurn;
  let takingForMod = false;
  let modQueue = [];
  let lastModHeartbeat = Number.NEGATIVE_INFINITY;
  // Priority messages whose answer to the hub waits for the mod's acknowledgement, by id.
  const modAcks = new Map();
  // A replica may disappear after the pod accepted a push but before recording it.
  // Keep only recent IDs and acknowledgements, never the body or a retryable refusal.
  const pushReceipts = new Map();
  const accountWatch = callback && token && typeof driver.createAccountWatch === 'function'
    ? driver.createAccountWatch({ env, files: fs.promises, send: sendStartReport, now, extensionAlive: () => modAlive(),
      interactive: mode === 'interactive' && env.AGENTHUB_UI_MODE !== 'chat' }) : null;
  // The mod is not there and will not come: what it would have done falls to the terminal.
  const withoutMod = () => accountWatch?.extensionMissing() === true;
  // The CLI's own usage-limit notice, read off its output (docs/account-limits.md). Armed once
  // per agent start; the hub hears the first hit and nothing more until the next start.
  const limitDetector = createLimitDetector({
    patterns: driver.limitPatterns,
    now,
    onHit: hit => {
      // A live mod reads the provider's rate-limit figures and reports them itself; a sentence
      // matched in the terminal would be a second, vaguer report of the same limit.
      if (modAlive()) return;
      void reportLimit({ source: 'output', resetsAt: hit.resetsAt, detail: hit.detail });
    }
  });
  // Mod reports already forwarded this start, keyed by window and reset time.
  const forwardedLimits = new Set();
  // Plain fleet messages as the agent's next turn, for a runtime whose hooks report its turns
  // (driver.turnHooks) and that has no mod to hand them to (docs/priority-messages.md, #173).
  const nextTurn = driver.turnHooks === true && mode === 'interactive'
    ? createNextTurnDelivery({
      now, fetchImpl, callback, token, get takeMessages() { return driver.fleetNextTurn !== false || withoutMod(); },
      interruptKeys: driver.interruptKeys, guard: noDialog,
      wait: ms => new Promise(resolve => setTimeoutImpl(resolve, ms)),
      Terminal: supplied.HeadlessTerminal && (() => supplied.HeadlessTerminal),
      log: line => console.log('[agent] ' + line)
    })
    : null;
  // A turn that stops progressing without ending (#562, docs/stalled-turns.md). Only for a driver
  // that can tell its animation from its progress on the screen; without hooks an interactive
  // TUI has no turn to watch.
  const stallWatch = typeof driver.progressScreen === 'function' && (mode !== 'interactive' || nextTurn)
    ? createStallWatch({ now, ...stallSettings(env) })
    : null;
  // Keys a person sends while a message is being typed in: they go in after its Enter instead of
  // landing in the middle of it.
  nextTurn?.suspend(runtimeDraining);
  let inputHeldForTyping = [];
  let clearTarget = null;
  // A model switch in progress (#478), and the listeners that see the CLI's output while it waits
  // for the confirmation.
  let modelSwitching = false;
  const outputTaps = new Set();
  // Whether the person left text in the CLI's prompt box that was not submitted (#478). A typed
  // command would be appended to it and sent as one line. Narrower than the fleet path's "keys
  // since the last prompt": answering a question or approval, moving through a menu and sending a
  // slash command from the composer (which no prompt hook reports) leave no draft behind, and
  // counting them blocked the switch until the next message. Enter submits what is in the box,
  // Ctrl+C and Ctrl+U empty it.
  let promptDraft = false;
  function trackPromptDraft(data) {
    if (typeof data !== 'string' || isTerminalReply(data)) return;
    if (/[\r\n\x03\x15]$/.test(data)) { promptDraft = false; return; }
    if (activityWaitingFor) return;
    const text = data.replace(/\x1b\[20[01]~/g, '');
    // An escape sequence is a key (arrows, Escape, function keys), not text in the box.
    if (text.startsWith('\x1b')) return;
    if (/[^\x00-\x1f\x7f]/.test(text)) promptDraft = true;
  }
  // The handover of a context clear not yet seen in the fresh transcript (#336). Inside the state
  // directory, so the archive carries it to a pod that replaces this one.
  const handoverFile = require('node:path').join(home, driver.stateDir, 'agenthub-context-handover.json');
  // A delivery that failed so far, for the Workspace banner; null once delivered.
  let handoverProblem = null;
  const contextClear = nextTurn && driver.contextClearCommand && !chatMode
    ? createContextClear({
      store: {
        load() {
          try { return JSON.parse(fs.readFileSync(handoverFile, 'utf8')); } catch { return null; }
        },
        save(state) {
          fs.writeFileSync(handoverFile + '.tmp', JSON.stringify(state), { mode: 0o600 });
          fs.renameSync(handoverFile + '.tmp', handoverFile);
          // The next tick archives instead of waiting out the interval.
          stateTicksSinceUpload = STATE_ARCHIVE_EVERY_TICKS;
        },
        remove() {
          try { fs.rmSync(handoverFile, { force: true }); } catch {}
          stateTicksSinceUpload = STATE_ARCHIVE_EVERY_TICKS;
        }
      },
      scheduleAtSafePoint: (action, options) => nextTurn.scheduleAtSafePoint(action, options),
      clear: async () => {
        if (exited || !term || restartReason !== null || runtimeDraining) throw new Error('context_clear_unavailable');
        clearTarget = term;
        // The clear command is typed at a safe point, but a question left open on the hub must
        // not outlive the conversation that asked it.
        reportQuestionDialog(null);
        const previous = locateTranscript();
        if (!await injectTerminalInput(clearTarget, driver.contextClearCommand, { guard: noDialog,
          wait: ms => new Promise(resolve => setTimeoutImpl(resolve, ms))
        })) throw new Error('context_clear_unavailable');
        return previous;
      },
      waitForClear: async previous => {
        if (typeof driver.findTranscript === 'function' && !driver.contextClearScreen) {
          const deadline = now() + 15_000;
          while (locateTranscript() === previous && now() < deadline) {
            await new Promise(resolve => setTimeoutImpl(resolve, 100));
            assertClearTarget();
          }
          if (locateTranscript() === previous) throw new Error('context_clear_identity_unchanged');
        }
        // A driver's fresh-screen check confirms its clear command; it is not checked again before
        // a retry, since a typed handover replaces that screen whether or not the CLI took it.
        await nextTurn.waitForInputReady(clearTarget, () => scrollback, lastSize || { cols: 120, rows: 32 }, driver.contextClearScreen);
        assertClearTarget();
      },
      waitForInput: async () => {
        assertClearTarget();
        await nextTurn.waitForInputReady(clearTarget, () => scrollback, lastSize || { cols: 120, rows: 32 });
        assertClearTarget();
      },
      deliver: async (text, { attempt }) => {
        return nextTurn.typeHandover(clearTarget, text, () => scrollback, lastSize || { cols: 120, rows: 32 }, { retry: attempt > 1 });
      },
      verify: async (text, previous, { submitted }) => {
        // The transcript is the record of what the model gets. A prompt event only says that
        // something was submitted, and an owner message the CLI had queued during the clearing
        // turn is submitted too (#336). The first lines are enough to tell, JSON-escaped the way
        // the transcript stores them.
        const needle = JSON.stringify(text.split('\n').slice(0, 2).join('\n').slice(0, 160)).slice(1, -1);
        // Without a prompt event the CLI most likely never took it: one look, then the next attempt.
        const deadline = now() + (submitted ? HANDOVER_VERIFY_MS : 0);
        for (;;) {
          const file = locateTranscript();
          let found = false;
          if (file) {
            try { found = fs.readFileSync(file, 'utf8').toString().includes(needle); } catch {}
          }
          if (found) return { fresh: file !== previous };
          if (now() >= deadline) return null;
          await new Promise(resolve => setTimeoutImpl(resolve, 200));
        }
      },
      log: line => console.log('[agent] ' + line),
      onDelivered: ({ fresh, attempt, round }) => {
        console.log('[agent] Context handover delivered (attempt ' + attempt + (round ? ', fallback round ' + round : '') + ')' +
          (fresh ? '' : '; the conversation was not cleared, so it went into the previous one'));
        if (handoverProblem) setHandoverProblem(null);
      },
      onError: (error, { retry, deferred }) => {
        const reason = error && error.message || String(error);
        const next = deferred ? 'it is sent when the agent is back'
          : retry ? 'it is sent at the next safe point' : 'it stays saved and is sent at the next agent start';
        console.warn('[agent] Context handover not delivered (' + reason + '); ' + next + '.');
        const notice = '\r\n[agent] Context handover not delivered yet (' + reason + '); ' + next + '.\r\n';
        remember(notice);
        broadcast(notice);
        setHandoverProblem({ reason, next });
        // The agent came back while this attempt was still waiting on the one it replaced; its
        // start found the handover still queued and left it to this attempt.
        if (deferred && term && term !== clearTarget && !exited && restartReason === null && !runtimeDraining) {
          setTimeoutImpl(() => contextClear.resume(), 0);
        }
      }
    }) : null;
  function assertClearTarget() {
    if (term !== clearTarget || exited || restartReason !== null || runtimeDraining) throw new Error('context_clear_agent_restarted');
  }
  function handoverFrame() {
    return JSON.stringify({ type: 'agenthub', subtype: 'handover', failed: handoverProblem !== null,
      ...(handoverProblem ? handoverProblem : {}) });
  }
  function setHandoverProblem(value) {
    handoverProblem = value;
    for (const socket of activityClients) safeSend(socket, handoverFrame());
  }

  function remember(chunk, structured = false) {
    signInPrivacy.feed(chunk, structured);
    scrollback += chunk;
    if (scrollback.length > MAX_BUFFER) scrollback = scrollback.slice(-MAX_BUFFER);
  }

  function safeSend(socket, data) {
    if (socket && socket.readyState === socket.OPEN) {
      try { socket.send(data); } catch {}
    }
  }

  // Activity is opt-in so older terminal viewers keep receiving only PTY bytes. Control frames
  // are never remembered: replaying an old working state would leave a finished turn spinning.
  const requestWatch = createRequestWatch({ now, setIntervalImpl, clearIntervalImpl, withdraw: async id => {
    const response = await fetchImpl(`${callback}/permission/${id}/expire?interrupted=true`, { method: 'POST', redirect: 'error',
      headers: { ...hubHeaders, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
    // A refusal stays one; only a hub that is away is asked again.
    return !isPassingStatus(response.status);
  } });
  const activityClients = new Set();
  // Older hubs subscribe without a role. Only a positive grant includes command details.
  const detailClients = new WeakSet();
  let activityTimer = null;
  // What a waiting turn waits for: 'approval' (a permission dialog) or 'answer' (a question), or
  // null while it works.
  let activityWaitingFor = null;
  // The questions an open question tool asks, from its own input (#343); [] when none is open
  // or the CLI reported none.
  let activityQuestions = [];
  // The tool call the CLI's permission dialog asks about (#835), while it is open.
  let activityApproval = null;
  // The calls whose approval requests wait at the hub, by request id. The hub does not say here
  // when one is decided, so they go with the turn; the Workspace reads only those still pending.
  let pendingApprovals = [];
  // Parallel hooks can lead to just one dialog. Track the visible wait, not the number
  // of tool calls or keystrokes. Keep watching until the turn ends: the dialog can
  // appear late or come back after the person closes the transcript view.
  let watchingApproval = false, missingScreens = 0;
  // The hooks that wait beside an open question for a hub that was away (#1089): the turn each belongs to,
  // and until when its "still trying" counts. One that was killed cannot take it back, and it looks once a minute.
  const approvalWatches = new Map();
  let approvalWatch = 0, approvalTurn = 0;
  const hubAway = () => [...approvalWatches.values()].some(entry => entry.turn === approvalTurn && entry.waitingUntil > now());
  function checkApprovalScreen() {
    if (!watchingApproval || !terminalScreen) return;
    if (driver.terminalApprovals(detectMenu(terminalRows()))) {
      missingScreens = 0;
      if (!terminalWaits.size) openTerminalWait();
      if (activityWaitingFor !== 'approval') {
        activityWaitingFor = 'approval';
        publishActivity();
      }
    } else if (++missingScreens === 2) {
      // Ignore a blank frame while the CLI redraws or advances to the next dialog.
      for (const close of terminalWaits) close();
      if (activityWaitingFor === 'approval') {
        activityWaitingFor = null;
        activityApproval = null;
        publishActivity();
      }
    }
  }
  if (driver.terminalApprovals && nextTurn) setIntervalImpl(checkApprovalScreen, 300).unref?.();
  // Serialize each wait's reports so a reconnect cannot overtake its own close.
  const terminalWaits = new Set();
  function openTerminalWait() {
    if (!driver.terminalApprovals || !callback || !token) return;
    const waitId = crypto.randomUUID();
    let open = true, busy = false, retryUntil = 0;
    async function report() {
      if (busy) return;
      busy = true;
      const snapshot = open;
      let delivered = false;
      try {
        const response = await fetchImpl(callback + '/terminal-approval', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ waitId, open: snapshot })
        });
        delivered = response.ok;
      } catch { /* The next heartbeat also repairs a lost open or close. */ }
      busy = false;
      if (snapshot !== open) return report();
      if (!open && (delivered || now() >= retryUntil)) clearIntervalImpl(timer);
    }
    function close() {
      terminalWaits.delete(close);
      open = false;
      retryUntil = now() + 30000;
      void report();
    }
    terminalWaits.add(close);
    const timer = setIntervalImpl(report, 10000);
    timer.unref?.();
    void report();
  }
  function closeTerminalWaits() {
    watchingApproval = false;
    for (const close of terminalWaits) close();
  }

  // The hub's questionPending follows the question tool too (#343): set with the question's own
  // text when it opens (the chat relays post it), cleared when it is answered, cancelled or the
  // turn ends. The turn-end notifications of these CLIs are idle and no longer set it. One chain,
  // so a clear never overtakes the notify it belongs to.
  let hubQuestionOpen = false;
  let hubQuestionCalls = Promise.resolve();
  function hubCall(pathName, body) {
    hubQuestionCalls = hubQuestionCalls.then(() => fetchImpl(callback + pathName, { method: 'POST',
      headers: { ...hubHeaders, ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(env.AGENTHUB_MODEL_LAUNCH ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000) })).catch(() => {});
    return hubQuestionCalls;
  }
  // The open question dialog itself, reported on its own (#361): questionPending also marks a
  // finished turn, a secret request and a permission notification, so the sidebar
  // could not tell "a question with choices waits" from "your turn". Null when none is open, ''
  // for one without text; undefined until the first report, so a session agent that comes back
  // after its container restarted clears what the old one may have left open on the hub.
  let hubDialogTitle;
  function reportQuestionDialog(questions) {
    if (!callback || !token) return;
    const first = questions && secretMask.mask((questions[0]?.question || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim());
    const title = !questions ? null : first.length <= DIALOG_TITLE_MAX ? first
      : first.slice(0, DIALOG_TITLE_MAX - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
    if (title === hubDialogTitle) return;
    hubDialogTitle = title;
    void hubCall('/question-state', title === null ? { open: false } : { open: true, title });
  }
  function openHubQuestion(questions) {
    reportQuestionDialog(questions);
    if (!callback || !token) return;
    hubQuestionOpen = true;
    const text = questions.map(entry => [(entry.header ? entry.header + ': ' : '') + entry.question,
      ...entry.options.map((option, index) => `${index + 1}. ${option.label}${option.description ? ' — ' + option.description : ''}`)].join('\n')).join('\n\n');
    const message = secretMask.mask(text || 'The agent is asking a question.');
    // One Enter cannot finish a multi-select or advance through a whole questionnaire.
    const singleReply = questions.length === 1 && !questions[0].multiSelect;
    void hubCall('/notify', { event: 'question', message: reminderTurn.whole(message), singleReply, questionNumber });
  }
  function closeHubQuestion() {
    reportQuestionDialog(null);
    if (!hubQuestionOpen || !callback || !token) return;
    hubQuestionOpen = false;
    void hubCall('/turn-started');
  }
  let activityIdleOverride = false;
  let activityPromptAt = now();
  let activityLastOutput = 0;
  let activityLastFrame = '';
  // A CLI that keeps keys typed before it has drawn takes input from the moment it is spawned. One
  // that drops them names its input box (driver.inputReadyScreen), and is ready once this
  // attempt's own output shows it (docs/session-starting.md).
  let agentReady = false;
  let readyCheck = null;
  let readyCheckAgain = false;
  let HeadlessTerminal = supplied.HeadlessTerminal;
  function checkAgentReady() {
    if (agentReady || !term) return;
    if (readyCheck) { readyCheckAgain = true; return; }
    // Images install modules beside common/; source checkouts install them in session-agent/.
    HeadlessTerminal ||= require(require.resolve('@xterm/headless', {
      paths: [__dirname, require('node:path').join(__dirname, '..', 'session-agent')]
    })).Terminal;
    const checking = term;
    readyCheck = renderScreen(attemptOutput, lastSize || { cols: 120, rows: 32 }, HeadlessTerminal).then(rows => {
      if (term === checking && driver.inputReadyScreen(rows)) {
        agentReady = true;
        publishActivity();
      }
    }).catch(() => {}).finally(() => {
      readyCheck = null;
      if (readyCheckAgain) { readyCheckAgain = false; checkAgentReady(); }
    });
  }
  let stateWithheld = false;
  function persistenceFrame() {
    return JSON.stringify({ type: 'agenthub', subtype: 'persistence', withheld: stateWithheld, ...(historyGap ? { historyGap: true } : {}) });
  }
  function setStateWithheld(value) {
    if (stateWithheld === value) return;
    stateWithheld = value;
    console.warn(value ? '[agent] State not saved: sign-in data present or privacy scan incomplete.' : '[agent] State saving resumed.');
    for (const socket of activityClients) safeSend(socket, persistenceFrame());
  }
  // Leads the exit reason, so the failed session says why instead of showing the CLI's last
  // lines about an interruption nobody in the session asked for.
  let stallInterruption = null;
  // The agent's screen as a terminal that saw every byte of this attempt. A replay of the
  // scrollback's tail is not that: with a CLI that redraws a timer every second, the replayed
  // window no longer reaches back to a full draw after a few minutes. The fragment it renders
  // then differs at every check, which read as progress, so a stalled turn was never reported.
  let terminalScreen = null;
  function terminalRows() {
    const buffer = terminalScreen.buffer.active;
    const rows = [];
    for (let i = 0; i < terminalScreen.rows; i++) rows.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '');
    return rows;
  }
  // Counts the question dialogs, so that an answer meant for one never goes into the next.
  let questionNumber = 0;
  /**
   * Whether text may be written now: at a prompt, or, with `question`, into that open question. Whoever gets
   * true must write before awaiting anything else. Apart from a question, which its hook reports before it is
   * drawn, the screen decides: the CLIs show their approvals, sign-in and pickers there and in no hook.
   */
  async function mayType(typed, question = null) {
    // Everything the CLI has drawn so far.
    if (terminalScreen) await new Promise(resolve => terminalScreen.write('', resolve));
    const asking = activityWaitingFor === 'answer';
    if (question === null) return !activityWaitingFor && !(terminalScreen && openDialog(terminalRows(), typed));
    return asking && question === questionNumber
      && !(terminalScreen && driver.terminalApprovals?.(detectMenu(terminalRows())));
  }
  function noDialog(typed) { return mayType(typed); }
  // The last text each connection wrote through the guard, for the Enter that follows it.
  const guardedText = new WeakMap();
  // The same for what it means for the prompt, and a chat reply that waits for its Enter.
  const pageTexts = new WeakMap();
  const chatReplies = new WeakMap();
  const CHAT_REPLY_ENTER_MS = 5_000;
  // What a whole text leaves in the prompt once its Enter is out (#1210). A recorded command empties it and brings no
  // prompt report. An unknown one can stay there, and so can a text whose last word opens a list of files or skills: the
  // Enter then takes an entry of the list. Those count as left there until the CLI reports the prompt.
  function textLeaves(data) {
    const text = data.replace(/\x1b\[20[01]~/g, '').trim();
    const name = /^\/(\S+)(?: [^\n]*)?$/.exec(text)?.[1];
    if (driver.slashCommands?.builtins.some(command => command.name === name && !command.fillsPrompt)) return 'nothing';
    return text.startsWith('/') || /(?:^|\s)[@$]\S*$/.test(text) ? 'text' : 'report';
  }
  // `guard: true` in an input message is text for the prompt, a number the answer to that question. Only who
  // sends it gets an answer: an older page would draw the frame into its terminal.
  async function guardedInput(socket, message) {
    const target = term;
    const question = Number.isSafeInteger(message.guard) ? message.guard : null;
    let accepted = question !== null || message.guard === true;
    for (let waited = 0; accepted && nextTurn?.isTyping(); waited += 100) {
      if (waited >= 10_000) accepted = false;
      else await new Promise(resolve => setTimeoutImpl(resolve, 100));
    }
    const mayWrite = () => (message.launch == null || message.launch === env.AGENTHUB_MODEL_LAUNCH)
      && term === target && !exited && !runtimeDraining && restartReason === null && !nextTurn?.isTyping();
    accepted = accepted && await mayType(guardedText.get(socket) || '', question) && mayWrite();
    let reason;
    // Only the hub names the launch: a reply from a chat, which is a text and not a person's keys.
    const chat = message.launch !== undefined;
    if (accepted && chat && question === null && nextTurn) {
      ({ accepted, reason } = await chatReplyInput(socket, message.data, target));
    } else if (accepted && chat && question !== null && terminalScreen && driver.questionWaitsForPrompt?.(terminalRows())) {
      // The keys of the answer would go into the draft (#1210).
      accepted = false;
      reason = 'person_typed';
    } else if (accepted) {
      const data = !chat || message.data === '\r' ? message.data
        : typedReply(message.data, question === null && driver.pastesReplies === true);
      guardedText.set(socket, data === '\r' ? '' : data);
      const text = data === '\r' ? pageTexts.get(socket) : null, before = nextTurn?.promptInput();
      pageTexts.delete(socket);
      // Nobody pressed a key since the text, and there was nothing before it: the Enter took it out of the prompt.
      const whole = Boolean(text) && text.count === before.count;
      personInput(data, { keepsPrompt: whole });
      if (whole) nextTurn.wholeTextSent({ reports: text.leaves === 'report' });
      else if (nextTurn && data !== '\r' && question === null && !before.held && textLeaves(data) !== 'text')
        pageTexts.set(socket, { leaves: textLeaves(data), count: nextTurn.promptInput().count });
    }
    safeSend(socket, agenthubEvent('input', { accepted, ...(reason ? { reason } : {}) }));
  }
  // A reply from a chat comes as two messages, the text and its Enter. The text waits here for the Enter: written at
  // once, it would stay in the prompt next to what a person types in between. Without an Enter nothing is written.
  async function chatReplyInput(socket, data, target) {
    if (data !== '\r') {
      chatReplies.delete(socket);
      if (nextTurn.promptInput().held) return { accepted: false, reason: 'person_typed' };
      chatReplies.set(socket, { data, at: now() });
      return { accepted: true };
    }
    const reply = chatReplies.get(socket);
    chatReplies.delete(socket);
    if (!reply || now() - reply.at > CHAT_REPLY_ENTER_MS) return { accepted: false };
    const keys = typedReply(reply.data, driver.pastesReplies === true);
    signInPrivacy.personInput(keys);
    signInPrivacy.personInput(data);
    try {
      const sent = await nextTurn.typeMessage(target, reply.data, () => scrollback, lastSize || { cols: 120, rows: 32 },
        { unlessTyped: true, keys, leaves: textLeaves(reply.data) });
      return sent === null ? { accepted: false, reason: 'person_typed' } : { accepted: sent };
    } finally { releaseHeldKeys(target); }
  }
  function stallBusy() {
    if (exited || !term || chatMode || restartReason !== null || runtimeDraining) return false;
    // An unattended run is one turn from start to exit; an interactive one is busy between its
    // prompt and its Stop hook, and not while it waits for a person.
    if (mode !== 'interactive') return true;
    return nextTurn?.state === 'busy' && !activityWaitingFor && !activityIdleOverride;
  }
  // A CLI that writes each finished item to its transcript shows progress there that the screen
  // may not (a long command's output scrolls nothing new into view).
  function transcriptMark() {
    if (!transcriptFile) return '';
    try { return String(fs.statSync(transcriptFile).size); } catch { return ''; }
  }
  // Only for sessions nobody watches (Autonomous, Scheduled): an interactive session gets the
  // Workspace notice and its person decides. Ctrl+C ends a non-interactive CLI's run, so the
  // session finishes as failed instead of holding its pod and account for hours.
  function interruptStalledTurn(minutes) {
    const text = 'Turn interrupted after ' + minutes + ' min without progress.';
    stallInterruption = text;
    console.log('[agent] ' + text);
    const line = '\r\n[agent] ' + text + '\r\n';
    remember(line);
    broadcast(line);
    try { term.write('\x03'); } catch {}
  }
  function activityState(quietMs = IDLE_QUIET_MS) {
    let state = 'idle';
    if (!activityIdleOverride && nextTurn?.state === 'busy' && !activityWaitingFor && driver.failedTurnEnded) {
      try { activityIdleOverride = driver.failedTurnEnded({ file: transcriptFile, after: activityPromptAt, fs }); } catch {}
    }
    if (!exited && restartReason === null && !runtimeDraining && !activityIdleOverride) {
      if (nextTurn) state = nextTurn.state === 'busy'
        ? (activityWaitingFor ? 'waiting' : 'working') : nextTurn.state;
      else state = activityLastOutput > 0 && now() - activityLastOutput < quietMs ? 'working' : 'idle';
    }
    return state;
  }
  // What the hub is told for the self-deletion (work-report.js). An unattended run is one turn until
  // it exits. Without turn hooks, any output since the last report counts, not only that of the last moment.
  let modelOutput;
  let fileTurnStarted = false;
  let firstFileReport = false;
  let loginWrapper = false;
  function filePromptDelivered() {
    if (env.AGENTHUB_WAIT_FOR_FILES !== '1' || fileTurnStarted) return;
    // Terminal drivers hand the prompt over with the start. A pipe must finish its write first.
    fileTurnStarted = firstFileReport = true;
    workReport?.check();
  }
  function workSample() {
    if (env.AGENTHUB_WAIT_FOR_FILES === '1' && !fileTurnStarted && !loginWrapper) return { state: 'idle' };
    if (firstFileReport) {
      firstFileReport = false;
      return { state: 'working', mark: 'first-file-turn' };
    }
    // Some drivers have no transcript projection. Follow output already seen by the work reporter.
    if (driver.modelEvidence === 'activity' && activityLastOutput !== modelOutput) {
      modelOutput = activityLastOutput;
      void models?.check();
    }
    const state = mode !== 'interactive' ? (exited ? 'idle' : 'working') : activityState(WORK_REPORT_MS);
    // A CLI's spinner is output as well and would hide a turn that hangs. So output is progress
    // only where nothing better is known.
    if (loginWrapper && state === 'working') fileTurnStarted = true;
    const better = nextTurn || typeof driver.findTranscript === 'function';
    return { state, mark: turnEvents + '|' + stallProgress + '|' + transcriptMark() + '|' + (better ? '' : activityLastOutput) };
  }
  let turnEvents = 0;
  let completedHookTurn = false;
  let stallProgress = '';
  const workReport = callback && token ? createWorkReport({ now, sample: workSample, send: state =>
    fetchImpl(callback + '/agent-state', { method: 'POST', headers: { ...hubHeaders, 'Content-Type': 'application/json',
        ...(env.AGENTHUB_MODEL_LAUNCH ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
      body: JSON.stringify({ state, ...(fileTurnStarted ? { firstTurn: true } : {}), memory: require('./memory').memorySample() }), signal: AbortSignal.timeout(WORK_SEND_TIMEOUT_MS) })
      .then(response => response.ok ? 'taken' : [401, 404].includes(response.status) ? 'refused' : 'lost') }) : null;
  function activityFrame(details = false) {
    const source = nextTurn ? 'hooks' : 'output';
    const state = activityState();
    let reason;
    if (state === 'waiting') reason = activityWaitingFor;
    const questions = reason === 'answer' && activityQuestions.length ? maskQuestions(activityQuestions, text => secretMask.mask(text)) : null;
    // Neither goes to somebody who may only watch. The conversation cuts a tool call's raw input, the
    // terminal shows a part of it, and any field sent beside them can hold more than both.
    const approval = details && reason === 'approval' && activityApproval
      ? maskApproval(activityApproval, text => secretMask.mask(text)) : null;
    const approvals = details && (state === 'working' || state === 'waiting') ? pendingApprovals.map(entry => maskApproval(entry, text => secretMask.mask(text))) : [];
    // Whether the CLI runs and takes input, apart from what its turn is doing. A hook-driven
    // state stays 'unknown' until the CLI's first hook, which an idle TUI never fires before a
    // person types; the Workspace waited for that and showed "Session starting" over a CLI that
    // was already reading keys (#306). See agentReady for when that is.
    const ready = agentReady && Boolean(term) && !exited && restartReason === null && !runtimeDraining;
    const stalled = stallWatch && stallBusy() ? stallWatch.stalled() : null;
    return JSON.stringify({ type: 'agenthub', subtype: 'activity', state, source, ready, guard: questionNumber, launch: env.AGENTHUB_MODEL_LAUNCH, ...(reason ? { reason } : {}), ...(questions ? { questions } : {}),
      ...(reason === 'approval' && hubAway() ? { hubAway: true } : {}),
      ...(approval ? { approval } : {}), ...(approvals.length ? { approvals } : {}),
      ...(stalled ? { stalled } : {}) });
  }
  function removeActivityClient(socket) {
    activityClients.delete(socket);
    if (!activityClients.size && activityTimer !== null) {
      clearIntervalImpl(activityTimer);
      activityTimer = null;
    }
  }
  function publishActivity() {
    workReport?.check();
    if (!activityClients.size) return;
    const frame = activityFrame(true);
    if (frame === activityLastFrame) return;
    activityLastFrame = frame;
    const watched = activityFrame();
    for (const socket of activityClients) safeSend(socket, detailClients.has(socket) ? frame : watched);
  }

  function broadcast(data) {
    for (const socket of clients) safeSend(socket, data);
  }

  // The periodic run archives only when the interval has passed and the state differs from
  // what the last successful upload held; an idle session used to compress and upload the same
  // tens of megabytes every 30s around the clock. Only a successful upload is remembered, so a
  // failed one is retried on the next tick instead of waiting out the interval. The final run
  // (agent exit, SIGTERM) archives without asking: it is the last chance, and it must not
  // depend on the change detection being right.
  function persistState(final, done) {
    if (!statePut) return done && done(new Error('state storage unavailable'));
    const archive = signature => {
      const pending = signInPrivacy.flush();
      if (pending) { void pending.then(() => archive(signature)); return; }
      if (signInPrivacy.active()) {
        setStateWithheld(true);
        return done && done(new Error('sign-in state withheld'));
      }
      try {
        if (typeof driver.checkpointNativeIdentity === 'function') {
          const current = locateTranscript();
          if (current) driver.checkpointNativeIdentity({ file: current, env, home, fs });
        }
      } catch (error) {
        if (env.AGENTHUB_REQUIRE_NATIVE_RESUME === '1' || providerTargetRequest)
          return done && done(new Error('The native conversation checkpoint could not be saved: ' + error.message));
        // Ordinary sessions predate checkpoint metadata; an unwritable helper file must
        // not discard their native archive or prevent pause from preserving real state.
        console.warn('[agent] Native checkpoint unavailable; saving ordinary session state without it.');
      }
      const revision = signInPrivacy.revision();
      let directory;
      try {
        // Other processes share /tmp; neither the archive nor its .part file may use a predictable path.
        directory = fs.mkdtempSync(require('node:path').join(env.TMPDIR || require('node:os').tmpdir(), 'agenthub-state-'));
      } catch (error) { return done && done(error); }
      const file = require('node:path').join(directory, 'state.tgz');
      const finish = error => {
        try { fs.rmSync(directory, { recursive: true, force: true }); }
        catch { console.warn('[agent] Archive scratch cleanup failed.'); }
        if (done) done(error);
      };
      execFile('/bin/sh', ['-c', archiveScript(driver), 'sh', file], { cwd: home }, archiveError => {
        if (archiveError) return finish(archiveError);
        const upload = () => {
          const pending = signInPrivacy.flush();
          if (pending) { void pending.then(upload); return; }
          // An authorization screen can appear while tar runs. Never upload that snapshot,
          // even if the person already finished or cancelled the flow before tar exited.
          if (signInPrivacy.active() || revision !== signInPrivacy.revision()) {
            setStateWithheld(true);
            return finish(new Error('sign-in state changed'));
          }
          execFile('curl', uploadArgs(file, statePut, insecureStorage), error => {
            if (!error) { uploadedStateSignature = signature; stateTicksSinceUpload = 0; setStateWithheld(false); }
            finish(error);
          });
        };
        if (!signInPrivacy.retained()) return upload();
        require('./private-snapshot').sanitizeSnapshot({ directory, file, driver, privacy: signInPrivacy, execFile })
          .then(upload, () => {
            setStateWithheld(true);
            finish(new Error('sign-in snapshot could not be sanitized'));
          });
      });
    };
    if (final) return archive(null);
    if (++stateTicksSinceUpload < STATE_ARCHIVE_EVERY_TICKS) return done && done();
    // The signature is taken before the archive, so a file written while tar runs makes the
    // next signature differ and is picked up then rather than lost.
    execFile('/bin/sh', ['-c', signatureScript(driver)], { cwd: home }, (error, stdout) => {
      const match = error ? null : /^[0-9a-f]{64}\b/.exec(String(stdout || ''));
      const signature = match ? match[0] : null;
      if (signature && signature === uploadedStateSignature) return done && done();
      archive(signature);
    });
  }

  function persistScrollback(done) {
    if (!scrollPut) return done && done();
    let file;
    try {
      // A predictable file in shared /tmp can be replaced by a symlink before the upload.
      scrollbackDirectory ||= fs.mkdtempSync(require('node:path').join(env.TMPDIR || require('node:os').tmpdir(), 'agenthub-scrollback-'));
      file = require('node:path').join(scrollbackDirectory, 'scrollback.log');
      fs.writeFileSync(file, secretMask.mask(signInPrivacy.scrollback()), { mode: 0o600 });
    } catch { return done && done(); }
    execFile('curl', uploadArgs(file, scrollPut, insecureStorage), () => done && done());
  }

  // Rediscover on reads and persistence: /clear and /new replace a conversation without
  // replacing the PTY, so retaining the first path would freeze both Workspace and resume.
  function locateTranscript() {
    if (!transcriptCaughtUp) return null;
    return findTranscriptFile();
  }

  // Before the first launch the restored file is asked for as "touched from now on", so a
  // driver that falls back to the newest file since launch (one without a recorded thread id)
  // finds nothing rather than whichever thread happens to be newest in the archive.
  function findTranscriptFile() {
    if (typeof driver.findTranscript !== 'function') return transcriptFile;
    let found = null;
    try {
      found = driver.findTranscript({ env, home, cwd, fs, onModel: models?.record, launchedAt: firstLaunchedAt || now(), pid: term && term.pid });
    } catch {}
    // The path is interpolated into a shell command below; anything a driver could not have
    // derived from a home directory, a slug and a uuid is not a transcript.
    if (typeof found === 'string' && found && !/["'$`\\\s]/.test(found)) {
      if (found === transcriptFile) return transcriptFile;
      const previous = transcriptFile || env.AGENTHUB_PREVIOUS_TRANSCRIPT;
      // A provider can replace a projection with another source for the same native
      // session. Treating that as /clear duplicates its history on every fallback.
      const sameConversation = previous && typeof driver.sameTranscriptConversation === 'function' &&
        driver.sameTranscriptConversation(previous, found);
      const switched = previous && previous !== found && !sameConversation;
      // Adopted only once the CLI writes the new file. Until then the file that still grows is
      // the conversation: a lookup that named a path nobody writes recorded a clear and left the
      // Workspace on an empty file while the agent answered every message (#669). After /clear
      // the old file is complete and the new one appears with the first turn, so waiting costs
      // nothing there.
      const written = file => { try { fs.statSync(file); return true; } catch { return false; } };
      if (switched && !written(found) && written(previous)) return transcriptFile || previous;
      if (switched) {
        let history = '';
        try {
          const raw = fs.readFileSync(previous, 'utf8').toString();
          history = Buffer.from(raw.slice(0, raw.lastIndexOf('\n') + 1)).subarray(gapOffset).toString();
        } catch {}
        gapOffset = 0;
        const boundary = JSON.stringify({ type: 'agenthub_conversation', id: require('node:path').basename(found), text: 'Conversation cleared' }) + '\n';
        try { fs.appendFileSync(conversationHistoryFile, history + boundary); } catch (error) {
          console.log('[agent] Conversation history could not be preserved: ' + error.message);
        }
      }
      conversationCleared = conversationCleared || switched || env.AGENTHUB_CONVERSATION_CLEARED === '1';
      transcriptFile = found;
      transcriptUploaded = { size: -1, mtimeMs: -1 };
      stateTicksSinceUpload = STATE_ARCHIVE_EVERY_TICKS;
      try { fs.writeFileSync(conversationStateFile, JSON.stringify({ file: found, cleared: conversationCleared })); } catch {}
      if (conversationCleared) {
        const boundary = '\r\n[agent] Conversation cleared.\r\n';
        remember(boundary);
        broadcast(boundary);
      }
      console.log('[agent] Transcript: ' + found);
    }
    return transcriptFile;
  }

  // The last `max` characters, cut at a line boundary so the first line the hub keeps is a
  // whole JSON record rather than the tail of one.
  function tailLines(text, max) {
    if (text.length <= max) return text;
    const cut = text.slice(-max);
    const newline = cut.indexOf('\n');
    return newline === -1 ? cut : cut.slice(newline + 1);
  }

  // Uploads readable history plus the current native transcript: the whole view to S3, the capped
  // tail to the hub's Postgres copy. Skipped while the file has not changed — most 30-second
  // ticks of an idle session would otherwise re-upload megabytes for nothing.
  function persistTranscript(done) {
    // Both the object and the callback tail belong to the same history. Neither can
    // safely be replaced when the restored conversation ends before the hub window.
    if (historyUnavailable) return done && done();
    const pending = signInPrivacy.flush();
    if (pending) { void pending.then(() => persistTranscript(done)); return; }
    const file = locateTranscript();
    if (!file || (!transcriptPut && !callback)) return done && done();
    let stat;
    try { stat = fs.statSync(file); } catch { return done && done(); }
    if (stat.size === transcriptUploaded.size && stat.mtimeMs === transcriptUploaded.mtimeMs) {
      return done && done();
    }
    transcriptUploaded = { size: stat.size, mtimeMs: stat.mtimeMs };
    const boundary = conversationHistory();
    const toHub = () => {
      if (file !== transcriptFile) return done && done();
      if (!callback) return done && done();
      let text;
      // Twice the hub's cap before masking, which can lengthen the text, then the cap itself.
      try { text = signInPrivacy.mask(secretMask.mask(boundedTranscript(file, boundary, 2 * MAX_BUFFER))); } catch { return done && done(); }
      fetchImpl(callback + '/transcript', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-ndjson', 'X-Agent-Token': token },
        body: tailLines(text, MAX_BUFFER)
      }).then(response => { transcriptAccepted = response.ok && text.length > 0; })
        .catch(() => { transcriptAccepted = false; }).finally(() => done && done());
    };
    if (!transcriptPut) return toHub();
    // A file past the history window goes up as its newest part only (#620); so does a file that
    // needs masking. Only an unmasked file within the window is handed to curl as it is.
    if (stat.size + Buffer.byteLength(boundary) > historyMax || secretMask.active() || signInPrivacy.observed() || conversationCleared)
      return uploadMaskedTranscript(file, toHub, boundary);
    // No shell here: the file name is whatever the CLI chose for its session file, and a quote
    // or `$(` in it would otherwise become part of the command.
    execFile('curl', uploadArgs(file, transcriptPut, insecureStorage), toHub);
  }

  // The presigned urls in the environment expire twelve hours after the pod was created, and
  // every upload after that failed with a 403 nobody saw: the state a resume unpacks and the
  // transcript the Workspace reads both froze there (#111). Only a url the hub actually
  // returned replaces one, so a failed refresh keeps the current set for the next attempt; and
  // only an http(s) url, since curl would read anything starting with a dash as an option.
  function refreshArtifactUrls() {
    if (!callback || !token || !(statePut || scrollPut || transcriptPut)) return;
    fetchImpl(callback + '/artifact-urls', { method: 'POST', headers: { 'X-Agent-Token': token } })
      .then(response => {
        if (!response || !response.ok) throw new Error('HTTP ' + (response && response.status));
        return response.json();
      })
      .then(urls => {
        const usable = value => typeof value === 'string' && /^https?:\/\/\S+$/.test(value);
        let replaced = 0;
        if (statePut && usable(urls.statePutUrl)) { statePut = urls.statePutUrl; replaced++; }
        if (scrollPut && usable(urls.scrollbackPutUrl)) { scrollPut = urls.scrollbackPutUrl; replaced++; }
        if (transcriptPut && usable(urls.transcriptPutUrl)) { transcriptPut = urls.transcriptPutUrl; replaced++; }
        console.log('[agent] Upload urls refreshed: ' + replaced);
      })
      .catch(error => console.log('[agent] Upload urls not refreshed (' + error.message + ')'));
  }

  // With secrets to mask, the object storage copy is the masked text, handed to curl on stdin.
  // The CLI's own file stays as it is: the agent resumes from it, and a value replaced there
  // would be gone from its memory of the conversation. Not through a copy in /tmp, which is a
  // shared, predictable path that would hold the text a second time.
  function uploadMaskedTranscript(file, done, boundary = '') {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done(); } };
    let masked;
    try { masked = signInPrivacy.mask(secretMask.mask(storedTranscript(file, boundary))); } catch { return finish(); }
    try {
      const child = spawnProcess('curl', uploadArgs('-', transcriptPut, insecureStorage),
        { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('exit', finish);
      child.on('error', finish);
      child.stdin.on('error', () => {});
      child.stdin.write(masked);
      child.stdin.end();
    } catch {
      finish();
    }
  }

  function restoreScrollback(done) {
    if (env.AGENTHUB_RESUME !== '1' || !callback || scrollback) return done();
    let started = false;
    let stopped = false;
    // Starting the agent and fetching the history are deliberately decoupled. The agent
    // must come up even if the hub never answers, so a timer releases it; a reply that
    // arrives later still seeds the buffer, as long as nothing has been written to it —
    // prepending history behind live output would interleave the two.
    const start = reason => {
      if (started) return;
      started = true;
      console.log('[agent] History: ' + reason);
      done();
    };
    setTimeoutImpl(() => start('not restored in time, starting without it'), 30000);

    // Retried on purpose: this runs while the pod is still settling, and a single failed
    // lookup used to lose the whole conversation silently.
    const attempt = n => {
      if (stopped) return;
      fetchImpl(callback + '/scrollback', { headers: { 'X-Agent-Token': token } })
        .then(response => {
          if (!response || !response.ok) throw new Error('HTTP ' + (response && response.status));
          return response.text();
        })
        .then(text => {
          stopped = true;
          if (typeof text === 'string' && text && !scrollback) {
            remember(text);
            start('restored ' + text.length + ' characters');
          } else {
            start(text ? 'arrived too late, session already writing' : 'nothing stored yet');
          }
        })
        .catch(error => {
          if (stopped) return;
          if (n >= 4) {
            stopped = true;
            return start('unavailable after ' + n + ' attempts (' + error.message + ')');
          }
          console.log('[agent] History: attempt ' + n + ' failed (' + error.message + '), retrying');
          setTimeoutImpl(() => attempt(n + 1), n * 1000);
        });
    };
    attempt(1);
  }

  // The state archive a resume unpacks is written at most every two minutes and is lost with a
  // pod that dies without its SIGTERM, while the transcript reaches the hub every 30 seconds. So
  // the provider's file a resumed agent continues can be older than the hub's copy (#146). Left
  // alone, the agent resumed without its last turns, the Workspace read the older file live and
  // dropped them from view, and the next upload overwrote the hub's copy with it. The CLIs only
  // append to the file, so a hub copy that starts with what was restored is the same file further
  // on: what it has beyond that is appended before the agent starts. A copy that does not start
  // with it is a different history, and the restored file is kept as it is.
  // What the hub's copy has beyond the restored file, or null when it is not the same file. The
  // copy is the whole file, or past the history window only its newest part (#620), which then
  // starts at a line inside the restored file: the restored file from that line on has to be
  // where the copy begins.
  function continuation(local, stored) {
    if (stored.startsWith(local)) return stored.slice(local.length);
    const newline = stored.indexOf('\n');
    if (newline < 0) return null;
    const first = stored.slice(0, newline + 1);
    for (let at = local.indexOf(first); at >= 0; at = local.indexOf(first, at + 1)) {
      if (at > 0 && local[at - 1] !== '\n') continue;
      const overlap = local.length - at;
      if (overlap <= stored.length && local.startsWith(stored.slice(0, overlap), at)) return stored.slice(overlap);
    }
    return null;
  }

  // The CLIs only append, and each line carries its own id or timestamp, so the turns a copy adds
  // never repeat a restored line. One that does put an older database copy behind a newer object
  // window; appending it would write old turns after new ones into the file the CLI continues.
  function repeatsRestored(local, missing) {
    const added = new Set(missing.split('\n').filter(Boolean));
    for (let start = 0; start < local.length;) {
      let end = local.indexOf('\n', start);
      if (end < 0) end = local.length;
      if (added.has(local.slice(start, end))) return true;
      start = end + 1;
    }
    return false;
  }

  function catchUpTranscript(done) {
    if (transcriptCaughtUp) return done();
    let settled = false;
    const settle = reason => {
      if (settled) return;
      settled = true;
      transcriptCaughtUp = true;
      console.log('[agent] Transcript history: ' + reason);
      done();
    };
    setTimeoutImpl(() => settle('hub did not answer in time, resuming from the archive'), 15000);
    const file = findTranscriptFile();
    if (!file) return settle('no transcript restored');
    fetchImpl(callback + '/transcript', { headers: { 'X-Agent-Token': token } })
      .then(response => {
        if (!response || !response.ok) throw new Error('HTTP ' + (response && response.status));
        return response.text();
      })
      .then(stored => {
        if (settled) return;
        const raw = fs.readFileSync(file);
        const restored = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
        // The hub was sent the masked file, so it is compared with the restored one masked the
        // same way; the turns appended from it reach the agent as the hub has them.
        secretMask.refresh();
        const local = secretMask.mask(restored.toString('utf8'));
        if (typeof stored === 'string' && stored.startsWith(TRIMMED_LINE)) stored = stored.slice(TRIMMED_LINE.length);
        if (typeof stored !== 'string' || stored.length === 0) return settle('archive is current');
        // The owner's readable history includes previous contexts. Only the last segment
        // belongs in the native file the CLI resumes; restoring history would undo /clear.
        const hubWindow = stored;
        const boundaryAt = stored.lastIndexOf('{"type":"agenthub_conversation"');
        if (boundaryAt >= 0) stored = stored.slice(stored.indexOf('\n', boundaryAt) + 1);
        const visible = gapOffset && restored.length >= gapOffset
          ? secretMask.mask(restored.subarray(gapOffset).toString('utf8')) : local;
        const missing = continuation(visible, stored);
        if (missing === null) {
          if (local.includes(stored)) return settle('archive is current');
          historyGap = true;
          // Replaying the entire older native file would immediately push the hub
          // window out of bounded storage. Only new records follow the gap marker.
          const marker = JSON.stringify({ type: 'agenthub_conversation', id: require('node:path').basename(file),
            text: 'Earlier messages could not be joined', gap: true, offset: restored.length });
          try {
            fs.writeFileSync(conversationHistoryFile + '.part', hubWindow.trimEnd() + '\n' + marker + '\n');
            fs.renameSync(conversationHistoryFile + '.part', conversationHistoryFile);
            gapOffset = restored.length;
            conversationCleared = true;
          } catch { historyUnavailable = true; }
          for (const socket of activityClients) safeSend(socket, persistenceFrame());
          return settle('no overlap with saved history, preserving the hub copy');
        }
        if (missing.length === 0) return settle('archive is current');
        if (repeatsRestored(local, missing)) return settle('hub copy repeats restored turns, kept the archive');
        const extended = Buffer.concat([restored, Buffer.from(missing, 'utf8')]);
        fs.writeFileSync(file + '.agenthub-tmp', extended);
        fs.renameSync(file + '.agenthub-tmp', file);
        settle('appended ' + (extended.length - restored.length) + ' bytes the archive was missing');
      })
      .catch(error => settle('unavailable (' + error.message + '), resuming from the archive'));
  }

  function backupScrollback(done) {
    if (!callback) return done && done();
    fetchImpl(callback + '/scrollback', {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Agent-Token': token },
      body: secretMask.mask(signInPrivacy.scrollback())
    }).catch(() => {}).finally(() => done && done());
  }

  // Reports skills the agent created in its local skill directory back to the
  // hub (unchanged ones are skipped server-side). Best-effort with a hard timeout
  // so a slow hub can never eat the grace period needed for the state upload.
  function syncSkillsUp(done) {
    if (!callback || !token) return done && done();
    const script = require('node:path').join(__dirname, 'skills-sync-up.js');
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done && done(); } };
    try {
      const child = spawnProcess(process.execPath, [script], { env, stdio: 'ignore' });
      const timer = setTimeoutImpl(() => { try { child.kill(); } catch {} finish(); }, 8000);
      child.on('exit', () => { clearTimeout(timer); finish(); });
      child.on('error', () => { clearTimeout(timer); finish(); });
    } catch {
      finish();
    }
  }

  // One run at a time. The 30s tick used to start a new run whether or not the previous one
  // had finished, so once archiving a large state directory took longer than the tick, tar
  // and gzip processes piled up by the thousand, all writing the same archive, and starved
  // the pod until hooks timed out. A tick that finds a run in flight is skipped; a caller
  // that needs the final state (exit, SIGTERM) gets one more run after the current one.
  function persistAll(done, final = false, signInFlushed = false) {
    if (!signInFlushed) {
      const pending = signInPrivacy.flush();
      if (pending) {
        void pending.then(() => persistAll(done, final, true));
        return;
      }
    }
    if (persisting) {
      if (final && done) (persistWaiters || (persistWaiters = [])).push(done);
      return;
    }
    persisting = true;
    postResources();
    // The buffer itself is masked, once per tick and as a whole: every upload below then carries
    // the masked text, a reconnecting client is replayed it, and a value the PTY delivered in two
    // chunks is caught as well, which masking chunk by chunk would miss.
    if (secretMask.refresh()) scrollback = secretMask.mask(scrollback);
    if (transcriptCaughtUp && signInPrivacy.observed() && !signInPrivacy.active()) {
      const file = locateTranscript();
      const root = require('node:path').join(home, driver.stateDir);
      const sources = [{ root, excludes: stateExcludes(driver) }];
      // A configured native transcript directory can sit outside the archived state tree.
      const nativeHome = env[driver.name.toUpperCase() + '_HOME'];
      if (nativeHome && nativeHome !== root) sources.push({ root: require('node:path').join(nativeHome, 'sessions') });
      for (const source of [file, env.AGENTHUB_PREVIOUS_TRANSCRIPT, conversationHistoryFile]) {
        if (source) sources.push({ root: source });
      }
      signInPrivacy.releaseAbsent(sources, [], fs);
    }
    postUsage(() => syncSkillsUp(() => backupScrollback(() => persistScrollback(() => persistTranscript(() =>
      persistState(final, error => {
        persisting = false;
        const waiters = persistWaiters;
        persistWaiters = null;
        if (waiters) persistAll(nextError => { for (const waiter of waiters) waiter(nextError); }, true);
        if (done) done(error);
      }))))));
  }

  // The credential watcher runs beside this server, not under it: on pod stop only PID 1 — this
  // server — gets SIGTERM, and once it exits the kernel kills the watcher before its own SIGTERM
  // handler can upload a token the CLI rotated since the last poll. A provider that spends the
  // old refresh token on rotation then leaves a dead credential in the secret. So the watcher is
  // signalled here and given a bounded moment to finish, alongside the state persistence.
  function flushCredentialWatcher(done) {
    let pid;
    try {
      pid = Number.parseInt(String(fs.readFileSync(
        env.AGENTHUB_AUTH_WATCHER_PIDFILE || DEFAULT_WATCHER_PIDFILE, 'utf8')).trim(), 10);
    } catch {
      return done();
    }
    if (!Number.isSafeInteger(pid) || pid <= 1) return done();
    try { processLike.kill(pid, 'SIGTERM'); } catch { return done(); }
    const deadline = now() + WATCHER_FLUSH_WAIT_MS;
    (function wait() {
      let alive = true;
      try { processLike.kill(pid, 0); } catch { alive = false; }
      // A watcher inherited across exec can remain a zombie until the server exits.
      // Signal zero still succeeds even though the last upload is over.
      if (!alive || startOf(pid, fs) === null || now() >= deadline) return done();
      setTimeoutImpl(wait, WATCHER_POLL_MS);
    })();
  }

  let exitCallbacks = null;
  let shuttingDown = false;
  function beforeExit(done) {
    if (exitCallbacks) return void exitCallbacks.push(done);
    exitCallbacks = [done];
    let pending = 2;
    const finish = () => {
      if (--pending > 0) return;
      for (const callback of exitCallbacks) callback();
    };
    flushCredentialWatcher(finish);
    persistAll(finish, true);
  }

  // ---- Pod resource snapshot (CPU/memory from the cgroup, network from /proc/net/dev) ----

  function readNumberFile(file) {
    try {
      const value = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
      return Number.isFinite(value) ? value : null;
    } catch { return null; }
  }

  function readCpuSeconds() {
    // cgroup v2: cpu.stat has "usage_usec <n>"; v1 fallback: cpuacct.usage in nanoseconds.
    try {
      const stat = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8');
      const match = /^usage_usec\s+(\d+)/m.exec(stat);
      if (match) return parseInt(match[1], 10) / 1e6;
    } catch {}
    const v1 = readNumberFile('/sys/fs/cgroup/cpuacct/cpuacct.usage');
    return v1 === null ? null : v1 / 1e9;
  }

  function readMemoryBytes() {
    const v2 = readNumberFile('/sys/fs/cgroup/memory.current');
    if (v2 !== null) return v2;
    return readNumberFile('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  }

  function readNetworkBytes() {
    // /proc/net/dev: "iface: rx_bytes ... (8 cols) tx_bytes ..."; loopback is not traffic.
    try {
      let rx = 0, tx = 0, seen = false;
      for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n')) {
        const match = /^\s*([^:\s]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/.exec(line);
        if (!match || match[1] === 'lo') continue;
        rx += parseInt(match[2], 10); tx += parseInt(match[3], 10);
        seen = true;
      }
      return seen ? { rx, tx } : null;
    } catch { return null; }
  }

  // Best-effort: reports cumulative pod counters; the hub adds up the deltas. Skipped
  // entirely when none of the sources are readable (e.g. non-Linux dev environments).
  function postResources(done) {
    if (!callback || !token) return done && done();
    const cpuSeconds = readCpuSeconds();
    const memoryBytes = readMemoryBytes();
    const network = readNetworkBytes();
    if (cpuSeconds === null && memoryBytes === null && network === null) return done && done();
    fetchImpl(callback + '/resources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token },
      body: JSON.stringify({
        cpuSeconds: cpuSeconds || 0,
        memoryBytes: memoryBytes || 0,
        rxBytes: network ? network.rx : 0,
        txBytes: network ? network.tx : 0
      })
    }).catch(() => {}).finally(() => done && done());
  }

  // The CLI's own usage record, as cumulative totals (driver.readUsage, docs/usage-tracking.md).
  // Awaited as part of the persistence run rather than fired beside it like the resource
  // snapshot: an autonomous session often lives shorter than one tick, so the report on exit is
  // the only one, and it has to land before the process is gone. Only a changed total is sent,
  // and only one the hub accepted counts as sent, so a failed post is repeated next tick.
  // The body is rebuilt here from a fixed list of numeric fields, whatever the driver returned:
  // the files it reads hold the whole conversation, and none of it may reach the hub this way.
  let lastUsageReport = '';
  function postUsage(done, required = false, looked = false) {
    // A run that the provider refused at once is over before the first look.
    // Bounded, because the report repeats while the hub does not answer.
    if (accountWatch && !looked) return void Promise.race([accountWatch.check(transcriptFile),
      new Promise(resolve => setTimeoutImpl(resolve, 3_000))]).finally(() => postUsage(done, required, true));
    void models?.check(transcriptFile);
    if (!callback || !token || typeof driver.readUsage !== 'function') return done();
    let totals = null;
    try { totals = driver.readUsage({ env, home, fs }); } catch (error) {
      console.log('[agent] Usage not read: ' + (error && error.message ? error.message : error));
      if (required) return done(new Error('native_usage_unavailable'));
    }
    if (!totals || typeof totals !== 'object') return done(required ? new Error('native_usage_unavailable') : undefined);
    const body = JSON.stringify(usageReportBody(totals));
    if (body === lastUsageReport) return done();
    let failure = null;
    fetchImpl(callback + '/usage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token },
      body
    }).then(response => { if (response && response.ok) lastUsageReport = body; else if (required) failure = new Error('native_usage_not_acknowledged'); })
      .catch(() => { if (required) failure = new Error('native_usage_not_acknowledged'); }).finally(() => done(failure));
  }

  // The hub answers 503 when it cannot tell which run is the current one, and a restart of the hub loses a
  // report altogether. A run therefore repeats its report, but never past one deadline for all attempts, slow
  // answers included: the pod waits for the last one before it exits. A repeated report has no second effect.
  // Once it reports its end, no "Running" may follow: neither a repeated one nor one the hub still works on.
  let ending = false;
  let hubFailed = false;
  // The answer of an unattended run whose transcript ends with the skill reminder's turn (#1090).
  let runSummary = null;
  let runningReport = Promise.resolve();
  function postStatus(status, done, reason, deadline = now() + 60_000) {
    if (!callback) return done && done();
    const run = Boolean(env.AGENTHUB_RUN_UID);
    if (run && status === 'Running') {
      if (ending) return;
      runningReport = sendStatus(status, done, reason, deadline);
    } else if (run && !ending) {
      ending = true;
      runningReport.then(() => sendStatus(status, done, reason, deadline));
    } else sendStatus(status, done, reason, deadline);
  }

  function sendStatus(status, done, reason, deadline) {
    const run = Boolean(env.AGENTHUB_RUN_UID);
    return fetchImpl(callback + '/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...hubHeaders,
        ...(stopId && !run ? { 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH } : {}) },
      // The stored transcript can still belong to yesterday's scheduled run.
      body: JSON.stringify({ status, reason, ...(status === 'Succeeded' && stopId ? { stopId } : {}), ...(status !== 'Running' && mode !== 'interactive' && !transcriptAccepted
        ? { hasTranscript: false } : {}), ...(status === 'Succeeded' && runSummary ? { summary: runSummary } : {}) }),
      ...(run ? { signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - now()))) } : {})
    }).catch(() => null).then(async response => {
      let lost = !response || [502, 503, 504].includes(response.status);
      // A run whose browser was blocked failed for the hub, whatever the agent's exit code says. The hub answers 200
      // only then, so one that broke off is asked for again, and counts as failed if no whole answer follows.
      if (run && done && response?.status === 200) {
        try { hubFailed = (await response.json())?.status === 'Failed'; } catch { lost = hubFailed = true; }
      }
      if (run && lost && now() + 5000 < deadline) setTimeoutImpl(() => postStatus(status, done, reason, deadline), 5000);
      else if (hubFailed) done?.(true);
      else done?.();
    });
  }

  function agenthubEvent(subtype, fields) {
    return JSON.stringify({ type: 'agenthub', subtype, ...fields }) + '\n';
  }

  /**
   * Tells the hub this session's account is at its usage limit. The hub decides what follows —
   * marking the account, moving the session to another one — and answers with what it did;
   * nothing here depends on that answer beyond a log line.
   */
  function reportLimit(report) {
    if (!callback || !token) return Promise.resolve();
    if (report.detail) secretMask.refresh();
    const body = {
      source: report.source,
      kind: report.kind || null,
      percentUsed: typeof report.percentUsed === 'number' ? report.percentUsed : null,
      resetsAt: report.resetsAt || null,
      // The hub shortens it.
      detail: report.detail ? reminderTurn.whole(secretMask.mask(report.detail)) : null
    };
    console.log('[agent] Usage limit reported to the hub (' + report.source +
      (report.kind ? ', ' + report.kind : '') + (report.resetsAt ? ', resets ' + report.resetsAt : '') + ')');
    return fetchImpl(callback + '/account-exhausted', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token },
      body: JSON.stringify(body)
    }).then(response => {
      if (!response || !response.ok) {
        console.log('[agent] Usage limit report answered HTTP ' + (response && response.status));
        return;
      }
      return response.json().then(answer => {
        if (answer && answer.action) console.log('[agent] Hub action on the usage limit: ' + answer.action +
          (answer.switchedTo ? ' (' + answer.switchedTo + ')' : ''));
      }).catch(() => {});
    }).catch(error => {
      console.log('[agent] Usage limit report failed: ' + (error && error.message));
    });
  }

  function retryMessage() {
    if (chatMode) return agenthubEvent('info', { text: 'No saved conversation to resume — starting fresh.' });
    return '\r\n[agent] No saved conversation to resume — starting fresh.\r\n';
  }

  function endMessage(exitCode, signal) {
    if (chatMode) return agenthubEvent('exit', { code: exitCode, signal: signal || null });
    return '\r\n[agent] Session ended (code ' + exitCode +
      (signal ? ', signal ' + signal : '') + ').\r\n';
  }

  function restartMessage(reason) {
    const text = reason.text + ' — restarting the agent and resuming the conversation.';
    if (chatMode) return agenthubEvent(reason.subtype || 'info', { text });
    return '\r\n[agent] ' + text + '\r\n';
  }

  /**
   * Stops the agent so that handleAgentExit starts it again with the provider's resume command.
   * The conversation this pod ran is on its own disk, which is what the resume flags describe;
   * a session that started fresh in this pod therefore resumes exactly like one restored from
   * the archive would. `subtype` names the agenthub event the chat UI gets for the restart line.
   */
  function restartAgent(reason, subtype) {
    if (stopId || exited || !term) return false;
    // A provider that names its conversation itself does so only once it has written the file,
    // and that name is what its resume command takes; looking now means the restarted agent
    // resumes this conversation and not whichever one is newest on disk.
    locateTranscript();
    restartReason = { text: reason, subtype: subtype || 'info' };
    env.AGENTHUB_RESUME = '1';
    env.AGENTHUB_STATE_RESTORED = '1';
    const stopping = term;
    try { stopping.kill(); } catch {}
    setTimeoutImpl(() => {
      if (restartReason !== null && term === stopping) {
        try { stopping.kill('SIGKILL'); } catch {}
      }
    }, RESTART_KILL_GRACE_MS);
    return true;
  }

  function handleAgentExit(exitCode, signal) {
    closeTerminalWaits();
    if (shuttingDown) return;
    if (providerStopping) {
      exited = true; providerNativeStopped = true;
      for (const resolve of providerExitWaiters) resolve();
      providerExitWaiters.clear(); publishActivity();
      return;
    }
    if (restartReason !== null) {
      const message = restartMessage(restartReason);
      restartReason = null;
      // The restart gets its own one-time fallback to a fresh start, as a cross-pod resume has.
      retriedFresh = false;
      remember(message);
      broadcast(message);
      startAgent(true);
      flushDeferredMessages();
      return;
    }

    // PTY termination can report code zero alongside a fatal signal. Treating only
    // the code as authoritative would publish a killed target as successful.
    if (signal && !exitCode) exitCode = Number.isInteger(signal) ? 128 + signal : 1;
    const elapsedMs = now() - launchedAt;
    if (!stopId && !signal && !nativeResumeRequired && !providerTargetRequest && attemptedResume && !retriedFresh &&
        driver.isMissingResume(attemptOutput, exitCode, elapsedMs)) {
      retriedFresh = true;
      remember(retryMessage());
      startAgent(false);
      return;
    }

    exited = true;
    if (finishStop) {
      const finish = finishStop;
      finishStop = null;
      // A cleanup failure must not prevent the final snapshot and status report.
      return finish().catch(() => {
        console.warn('[agent] Could not finish process cleanup. Saving the run.');
      }).then(() => handleAgentExit(0));
    }
    const message = endMessage(exitCode, signal);
    remember(message);
    for (const socket of clients) {
      safeSend(socket, message);
      try { socket.close(1000); } catch {}
    }
    beforeExit(() => {
      if (shuttingDown) return;
      let failureReason;
      // Read once: a repeated report says the same, and the note goes away with the first.
      if (exitCode === 0 && mode !== 'interactive') runSummary = reminderTurn.runSummary(env, fs);
      reminderTurn.forget(env, fs);
      const report = () => postStatus(exitCode === 0 ? 'Succeeded' : 'Failed', failed =>
        setTimeoutImpl(() => processLike.exit(exitCode || (failed ? 1 : 0)), mode === 'interactive' ? 1500 : 200), failureReason);
      if (exitCode === 0) return report();
      // Whoever can read the session list must see nothing a scrollback reader could not. The
      // sign-in filter is flushed first, so a code drawn just before the exit is already known;
      // every line that held a captured authorization value is dropped, and the session's
      // secret values are masked. This attempt's own output rather than the filtered scrollback:
      // that one omits everything from a sign-in screen on, which hid the reason a device login
      // failed ("device auth failed with status 500").
      Promise.resolve(signInPrivacy.flush()).then(() => {
        const removed = '[sign-in data removed]';
        const shown = signInPrivacy.mask(stripAnsi(attemptOutput)).split('\n')
          .filter(line => !line.includes(removed)).join('\n');
        secretMask.refresh();
        const reason = exitReason(driver.name, exitCode, signal, shown, text => secretMask.mask(text));
        failureReason = stallInterruption || (nativeResumeRequired && attemptedResume &&
          driver.isMissingResume(attemptOutput, exitCode)
          ? 'The agent could not open its saved conversation. Check the saved state before resuming.' : reason);
        fs.writeFileSync(env.TERMINATION_MESSAGE_PATH || '/dev/termination-log',
          stallInterruption ? stallInterruption + ' ' + reason : failureReason);
      }).catch(() => { /* not in a pod */ }).finally(report);
    });
  }

  function chatEventType(line) {
    try {
      const event = JSON.parse(line);
      return event && typeof event.type === 'string' ? event.type : undefined;
    } catch {
      return undefined;
    }
  }

  function deliverChatLine(line) {
    if (chatEventType(line) === 'result' && outstandingRuntimeTurns > 0) outstandingRuntimeTurns -= 1;
    const payload = line + '\n';
    const type = chatEventType(line);
    if (!TRANSIENT_CHAT_EVENTS.has(type)) remember(payload, Boolean(type));
    if (type === 'result' || type === 'assistant') signInPrivacy.turn(type);
    broadcast(payload);
  }

  function startPiped(command) {
    const child = spawnProcess(command.cmd, command.args, {
      cwd, env: startEnv(), stdio: ['pipe', 'pipe', 'pipe']
    });
    // Writable streams can emit `error` in addition to invoking the write callback.
    // The callback assigns failure to its chat turn; this listener keeps the runtime alive.
    child.stdin.on('error', () => {});

    let pendingLine = '';
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      attemptOutput += text;
      pendingLine += text;
      let newline;
      while ((newline = pendingLine.indexOf('\n')) !== -1) {
        const line = pendingLine.slice(0, newline);
        pendingLine = pendingLine.slice(newline + 1);
        if (line.trim()) {
          deliverChatLine(line);
          limitDetector.feedChatLine(line);
        }
      }
    });

    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      attemptOutput += text;
      limitDetector.feedStderr(text);
      const payload = agenthubEvent('stderr', { text });
      remember(payload);
      broadcast(payload);
    });

    child.on('exit', (code, signal) =>
      handleAgentExit(code == null ? 1 : code, signal || undefined));

    chat = {
      async sendUser(text, delivery = {}) {
        const agentText = delivery.agentText ?? text;
        const event = {
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: agentText }] }
        };
        await new Promise((resolve, reject) => {
          try {
            child.stdin.write(JSON.stringify(event) + '\n', error => error ? reject(error) : resolve());
          } catch (error) {
            reject(error);
          }
        });
        // The CLI never echoes user input on stdout, so replays need our copy.
        const echoEvent = {
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
          agenthub_echo: true
        };
        if (delivery.attachments?.length) echoEvent.attachments = delivery.attachments;
        const echo = JSON.stringify(echoEvent) + '\n';
        remember(echo);
        broadcast(echo);
      },
      interrupt() {
        controlCounter += 1;
        const request = {
          type: 'control_request',
          request_id: 'agenthub-' + controlCounter,
          request: { subtype: 'interrupt' }
        };
        try { child.stdin.write(JSON.stringify(request) + '\n'); } catch {}
      },
      kill() { try { child.kill(); } catch {} }
    };
    term = { write() {}, resize() {}, kill: chat.kill };

    if (!attemptedResume && !promptSent && env.AGENTHUB_PROMPT) {
      promptSent = true;
      outstandingRuntimeTurns += 1;
      void chat.sendUser(env.AGENTHUB_PROMPT).then(filePromptDelivered).catch(() => {
        if (env.AGENTHUB_WAIT_FOR_FILES === '1') chat.kill();
      });
    }
  }

  let waitingForFiles = env.AGENTHUB_WAIT_FOR_FILES === '1';
  function startAgent(allowResume) {
    if (waitingForFiles) return;
    if (modNextTurn) {
      // A replacement CLI must establish its own liveness before we promise a next turn.
      lastModHeartbeat = Number.NEGATIVE_INFINITY;
      modPending = true;
    }
    // A restart may reconcile native state, but must never replay an ambiguously consumed handover.
    if (providerTargetRequest && providerPromptUsed) env.AGENTHUB_PROMPT = '';
    if (providerTargetRequest) providerPromptUsed = true;
    activityPromptAt = now();
    activityIdleOverride = false;
    // A question dialog dies with the CLI that drew it; a restarted CLI that kept it open would
    // ask again and report it again.
    activityWaitingFor = null;
    activityQuestions = [];
    activityApproval = null;
    pendingApprovals = [];
    closeHubQuestion();
    assertTaskIsText(driver, env, allowResume);
    const command = driver.buildCommand(env, allowResume);
    attemptedResume = driver.isResumeCommand(command);
    if (command.notice) {
      const line = '\r\n[agent] ' + command.notice + '\r\n';
      remember(line);
      broadcast(line);
    }
    attemptOutput = '';
    limitDetector.reset();
    forwardedLimits.clear();
    launchedAt = now();
    models?.reset(launchedAt);
    accountWatch?.started();
    if (!firstLaunchedAt) firstLaunchedAt = launchedAt;
    chatMode = command.pipe === true;
    // A piped CLI reads its stream from the start; there is no screen to wait for.
    agentReady = chatMode || typeof driver.inputReadyScreen !== 'function';
    console.log('[agent] driver=' + driver.name + ' mode=' + mode + ' resume=' + attemptedResume +
      (chatMode ? ' ui=chat' : '') +
      ' cwd=' + cwd + ' cmd=' + startLine(command));

    if (chatMode) {
      startPiped(command);
      return;
    }

    term = pty.spawn(command.cmd, command.args, {
      name: 'xterm-256color', cols: lastSize ? lastSize.cols : 120, rows: lastSize ? lastSize.rows : 32,
      // The program's environment can be a copy from before the wait for files, which added them to the task.
      cwd, env: command.taskOnStdin ? { ...startEnv(), AGENTHUB_PROMPT: env.AGENTHUB_PROMPT || '' } : startEnv()
    });

    // A login wrapper can wait for a person before it runs the command.
    // A script asks the person to sign in first, unless the driver says that it starts the CLI at once.
    loginWrapper = env.AGENTHUB_WAIT_FOR_FILES === '1' && command.cmd === 'bash' && !command.taskOnStdin && !command.startsCli;
    if (!loginWrapper) filePromptDelivered();
    // Without it there is no telling whether an Enter would answer a dialog.
    if (stallWatch || mode === 'interactive') {
      try { terminalScreen?.dispose(); } catch {}
      const size = lastSize || { cols: 120, rows: 32 };
      terminalScreen = new (headlessTerminal())({ cols: size.cols, rows: size.rows, allowProposedApi: true, scrollback: 0 });
      const ptyWrite = term.write.bind(term);
      if (stallWatch) term.write = data => { stallWatch.input(); return ptyWrite(data); };
    }
    // A restored scrollback can already contain an empty prompt before this process draws
    // anything. A fresh CLI with a launch task can also draw one before submitting that task.
    completedHookTurn = false;
    nextTurn?.agentStarted(driver.startupIdleScreen && (attemptedResume || !env.AGENTHUB_PROMPT)
      ? { screen: driver.startupIdleScreen, output: () => attemptOutput } : null);
    if (contextClear) contextClear.resume();
    term.onData(data => {
      activityLastOutput = now();
      terminalScreen?.write(data);
      if (nextTurn) nextTurn.agentOutput();
      attemptOutput += data;
      remember(data);
      broadcast(data);
      for (const tap of outputTaps) tap(data);
      limitDetector.feedTerminal(data);
      if (!agentReady) checkAgentReady();
    });

    term.onExit(({ exitCode, signal }) => handleAgentExit(exitCode, signal));
    // Subscribers otherwise learn of the new process on the next 500 ms tick.
    publishActivity();
  }

  function attachmentPath(file) {
    return typeof driver.terminalAttachmentPath === 'function'
      ? driver.terminalAttachmentPath(file, { env, home, fs })
      : file.localPath;
  }

  function attachmentDelivery() {
    const capabilities = driver.attachmentCapabilities;
    if (capabilities.localImagePaths) return 'localImagePaths';
    if (capabilities.mcpImages) return 'mcpImages';
    // The current stream-json transport has no native image argument. A future
    // provider protocol may select nativeImages before reaching this fallback.
    throw new Error('attachment_visual_delivery_unavailable');
  }

  function attachmentPrompt(text, attachments) {
    const lines = attachments.map(file => {
      const source = file.visualDelivery === 'localImagePaths'
        ? 'local path "' + file.localPath + '"'
        : 'file id "' + file.id + '" through agenthub_files.read_file';
      return '- ' + file.name + ' (' + file.mimeType + ', ' + file.size + ' bytes): ' + source;
    });
    const instruction = [
      '[AgentHub attachments]',
      ...lines,
      '',
      'Inspect each attached image visually before answering. Use the local visual Read path or agenthub_files.read_file as indicated. Do not infer image contents from the filename.',
      text ? '' : null,
      text || null
    ].filter(value => value !== null);
    return instruction.join('\n');
  }

  async function deliverAttachmentTurn(message) {
    const records = await attachmentMaterializer.materialize(message.attachments);
    const delivery = attachmentDelivery();
    const attachments = records.map(file => Object.freeze({
      ...file,
      visualDelivery: delivery
    }));
    const safeAttachments = attachments.map(file => ({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      visualDelivery: file.visualDelivery
    }));
    await chat.sendUser(message.text, {
      agentText: attachmentPrompt(message.text, attachments),
      attachments: safeAttachments
    });
  }

  function deliveryEvent(subtype, message) {
    if (!message.clientTurnId) return;
    return agenthubEvent(subtype, message.clientTurnId
      ? { clientTurnId: message.clientTurnId }
      : {});
  }
  function queueChatMessage(socket, message) {
    const attachments = message.attachments === undefined ? [] : message.attachments;
    if (!Array.isArray(attachments)) {
      safeSend(socket, agenthubEvent('error', { code: 'attachment_delivery_failed', clientTurnId: message.clientTurnId }));
      return;
    }
    if (runtimeDraining) {
      safeSend(socket, agenthubEvent('error', { code: 'runtime_updating', clientTurnId: message.clientTurnId }));
      return;
    }
    outstandingRuntimeTurns += 1;
    pendingChatDeliveries += 1;
    chatDelivery = chatDelivery
      .then(() => attachments.length ? deliverAttachmentTurn({ ...message, attachments }) : chat.sendUser(message.text))
      .then(() => { if (message.clientTurnId) safeSend(socket, deliveryEvent('chat_delivered', message)); })
      .catch(() => safeSend(socket, agenthubEvent('error', { code: 'attachment_delivery_failed', clientTurnId: message.clientTurnId })))
      .finally(() => { pendingChatDeliveries -= 1; });
  }
  let guardedInputs = Promise.resolve();
  function personInput(data, { keepsPrompt = false } = {}) {
    signInPrivacy.personInput(data);
    // What leaves nothing in the prompt, so that a chat reply may still be typed there (#1210): an answer to a dialog,
    // read before the key closes it below, and what the page does itself.
    const leavesPrompt = keepsPrompt || Boolean(activityWaitingFor);
    // The driver's interruption key cancels the whole turn inside a permission or question
    // dialog too, as it does while the turn works, and no hook follows (verified with the
    // pinned CLI, #252). Kept waiting, the Workspace asked for an approval at an idle prompt
    // until the next one.
    if (nextTurn?.state === 'busy' && driver.isTurnInterrupt?.(data)) {
      closeTerminalWaits();
      activityIdleOverride = true;
      activityWaitingFor = null;
      activityQuestions = [];
      activityApproval = null;
      pendingApprovals = [];
      closeHubQuestion();
      publishActivity();
    }
    // Drivers without a screen detector still signal selection through their input.
    if (!driver.terminalApprovals && activityWaitingFor === 'approval' && /[\r\n]|^[yYnN]$/.test(data)) {
      activityWaitingFor = null;
      publishActivity();
    }
    trackPromptDraft(data);
    if (nextTurn) {
      nextTurn.personInput(data, { leavesPrompt, idle: activityIdleOverride });
      if (nextTurn.isTyping()) {
        inputHeldForTyping.push(data);
        return;
      }
    }
    term.write(data);
  }
  const visibleSizes = new Map();
  let restoreSizeTimer = null;

  function resizeAgent(cols, rows) {
    signInPrivacy.resize(cols, rows);
    try { term?.resize(cols, rows); } catch {}
    try { terminalScreen?.resize(cols, rows); } catch {}
  }

  function applySize(cols, rows) {
    if (lastSize?.cols === cols && lastSize.rows === rows) return;
    lastSize = { cols, rows };
    if (!exited && !waitingForFiles) resizeAgent(cols, rows);
  }

  function fitVisibleTerminals() {
    if (restoreSizeTimer !== null) clearTimeoutImpl(restoreSizeTimer);
    restoreSizeTimer = null;
    let cols = Infinity, rows = Infinity;
    for (const size of visibleSizes.values()) {
      cols = Math.min(cols, size.cols);
      rows = Math.min(rows, size.rows);
    }
    applySize(cols, rows);
  }

  function leaveTerminal(socket) {
    const left = visibleSizes.delete(socket);
    if (visibleSizes.size) {
      if (left) fitVisibleTerminals();
      return;
    }
    // A redraw can repeat a whole conversation. Leave a usable grid alone.
    if (!left || !lastSize || (lastSize.cols >= 80 && lastSize.rows >= 24)) return;
    // Allow a reload to reconnect without reflowing the prompt twice.
    restoreSizeTimer = setTimeoutImpl(() => {
      restoreSizeTimer = null;
      if (!visibleSizes.size) applySize(120, 32);
    }, 3000);
    restoreSizeTimer?.unref?.();
  }

  function handleAgent(socket) {
    clients.add(socket);
    // Replay is a history read too; waiting for persistence leaves a 30-second disclosure window.
    secretMask.refresh();
    if (scrollback) safeSend(socket, secretMask.mask(scrollback));
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.type === 'subscribe' && message.channel === 'activity') {
        activityClients.add(socket);
        if (message.details === true && message.readonly !== true) detailClients.add(socket);
        else detailClients.delete(socket);
        if (activityTimer === null) {
          activityTimer = setIntervalImpl(publishActivity, 500);
          activityTimer?.unref?.();
        }
        safeSend(socket, activityFrame(detailClients.has(socket)));
        safeSend(socket, persistenceFrame());
        if (handoverProblem) safeSend(socket, handoverFrame());
        return;
      }
      // Geometry outlives the process. A replacement must start with the
      // current viewers even when input is suspended during the transition.
      if (message.type === 'terminal-hidden') return leaveTerminal(socket);
      if (message.type === 'resize') {
        if (message.workspace === true) return leaveTerminal(socket);
        if (Number.isInteger(message.cols) && Number.isInteger(message.rows) && message.cols > 0 && message.rows > 0) {
          visibleSizes.set(socket, { cols: message.cols, rows: message.rows });
          fitVisibleTerminals();
        }
        return;
      }
      if (exited) return;
      if (waitingForFiles) {
        safeSend(socket, agenthubEvent('error', { code: 'waiting_for_files', clientTurnId: message.clientTurnId }));
        return;
      }
      if (runtimeDraining) {
        // Native startup still needs terminal replies. They carry no prompt
        // text; blocking them can leave a correctly reserved target unable to draw its input.
        if (providerTargetRequest || providerSourceRequest) {
          if (message.type === 'input' && typeof message.data === 'string' && isTerminalReply(message.data)) {
            term?.write(message.data); return;
          }
        }
        safeSend(socket, agenthubEvent('error', { code: 'runtime_updating', clientTurnId: message.clientTurnId }));
        return;
      }
      if (chatMode) {
        if (message.type === 'chat' && typeof message.text === 'string' && chat) {
          if (message.clientTurnId !== undefined &&
              (typeof message.clientTurnId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(message.clientTurnId))) return;
          const hasAttachments = message.attachments !== undefined;
          if (message.text.trim() || hasAttachments) {
            queueChatMessage(socket, message);
          }
        } else if (message.type === 'interrupt' && chat) {
          chat.interrupt();
        }
        return;
      }
      if (message.type === 'input' && typeof message.data === 'string') {
        if (message.guard !== undefined) guardedInputs = guardedInputs.then(() => guardedInput(socket, message)).catch(() => {});
        else personInput(message.data, { keepsPrompt: message.menu === true });
      } else if (message.type === 'interrupt') {
        // Stop can race a completed turn or a second tap. At an idle prompt Ctrl+C can
        // discard a draft or quit. Without hooks a quiet CLI may still be working (#686).
        const stop = message.stop === true;
        if (stop && nextTurn && (nextTurn.state !== 'busy' || activityIdleOverride)) return;
        // Send now (#261) also interrupts, but must keep the queue's native shortcut.
        const keys = (stop && driver.stopKeys) || driver.interruptKeys || [ESCAPE];
        void (async () => {
          for (const [index, key] of keys.entries()) {
            if (index) await new Promise(resolve => setTimeoutImpl(resolve, INTERRUPT_PAUSE_MS));
            socket.emit('message', JSON.stringify({ type: 'input', data: key }));
          }
        })();
      }
    });
    socket.on('close', () => { leaveTerminal(socket); clients.delete(socket); removeActivityClient(socket); });
    socket.on('error', () => { leaveTerminal(socket); clients.delete(socket); activityClients.delete(socket); });
  }

  async function readBoundedBody(request, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of request) {
      total += chunk.length;
      if (total > maxBytes) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /**
   * PUT /agenthub/credentials: the hub hands over another of the owner's logins for this
   * provider. The request names no path — the file goes where the driver says and nowhere else
   * (docs/provider-accounts.md, "Switching the account"). The watcher baseline is written first
   * so the poll that follows the install does not upload the file straight back.
   *
   * PUT /agenthub/credentials/refresh (`live`): the same login with tokens the hub renewed
   * (docs/provider-accounts.md, "The hub owns each login"). Installed without a restart, and only
   * for a driver whose CLI is known to re-read its file; an older pod answers 404 here, which the
   * hub takes as "not this time" rather than falling back to a restart.
   */
  async function handleCredentialRequest(request, response, live = false) {
    if (!tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, 401, 'unauthorized');
      return;
    }
    if (request.method !== 'PUT') {
      response.setHeader('Allow', 'PUT');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    const provider = String(request.headers['x-agent-provider'] || '').toLowerCase();
    if (provider !== driver.name.toLowerCase()) {
      fileError(response, 409, 'provider_mismatch');
      return;
    }
    if (live && driver.reloadsCredentialLive !== true) {
      fileError(response, 409, 'live_reload_unsupported');
      return;
    }
    // A refresh still lands after the agent exited: whatever starts it next reads the file.
    if (exited && !live) {
      fileError(response, 409, 'agent_exited');
      return;
    }
    const declaredLength = Number.parseInt(request.headers['content-length'] || '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > credentials.MAX_CREDENTIAL_BYTES) {
      fileError(response, 413, 'credential_too_large');
      request.resume();
      return;
    }
    const body = await readBoundedBody(request, credentials.MAX_CREDENTIAL_BYTES);
    if (runtimeDraining) return fileError(response, 409, 'runtime_updating');
    if (!body) {
      fileError(response, 413, 'credential_too_large');
      return;
    }
    const valid = typeof driver.validCredential === 'function'
      ? driver.validCredential(body)
      : credentials.looksLikeJsonObject(body);
    if (!valid) {
      fileError(response, 400, 'invalid_credential');
      return;
    }
    if (live && driver.takesLiveReload?.(env, body) === false) {
      fileError(response, 409, 'live_reload_unsupported');
      return;
    }

    const target = credentials.credentialTarget(env, driver);
    credentials.writeBaselineHash(credentials.baselineFile(env), credentials.sha256(body), fs);
    if (typeof driver.installCredential === 'function') driver.installCredential(env, body, target, fs);
    else credentials.writeCredentialFile(target, body, fs);
    secretMask.refresh();
    if (live) {
      // The same login with new tokens: the CLI notices the file changed and uses it on its
      // next request, so a restart would only cost the user a running turn.
      console.log('[agent] Provider credential refreshed by the hub.');
      sendJson(response, 200, { installed: true, restarting: false });
      return;
    }
    // A reason from the hub (the automatic failover says why) replaces the generic line and
    // names the event, so a person reading the scrollback or the chat sees the switch happen.
    const reason = switchReason(request.headers['x-agent-switch-reason']);
    const restarting = reason
      ? restartAgent(reason, 'account-switched')
      : restartAgent('Provider account switched');
    console.log('[agent] Provider credential replaced' + (restarting ? '; restarting with resume.' : '.'));
    sendJson(response, 202, { installed: true, restarting });
  }

  /**
   * PUT /agenthub/git-credentials: the owner chose another stored git token for this session
   * (docs/git-credentials.md, "Switching the token of a running session"). Body
   * `{credentials, authors}` — the whole store and the per-host authors, rebuilt by the hub the
   * same way as at spawn. Nothing restarts: git reads the store and its config on every command,
   * and gh/glab/gt read theirs on every call, so the next push already uses the new token.
   */
  async function handleGitCredentialRequest(request, response) {
    if (!tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, 401, 'unauthorized');
      return;
    }
    if (request.method !== 'PUT') {
      response.setHeader('Allow', 'PUT');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    // Room for the store plus the authors list around it.
    const body = await readBoundedBody(request, gitIdentity.MAX_CREDENTIALS_BYTES * 2);
    if (!body) {
      fileError(response, 413, 'git_credentials_too_large');
      return;
    }
    let payload;
    try { payload = gitIdentity.parsePayload(body); } catch (error) {
      fileError(response, 400, error.message);
      return;
    }
    try {
      await installGitIdentity({ home: env.HOME || '/home/agent', ...payload });
    } catch (error) {
      console.error('[agent] Installing git credentials failed.');
      fileError(response, 500, 'git_credentials_install_failed');
      return;
    }
    console.log('[agent] Git credentials replaced by the hub.');
    sendJson(response, 200, { installed: true });
  }

  // Percent-encoded by the hub so a label with any character survives the header; control
  // characters are dropped so nothing in it can drive the terminal.
  function switchReason(header) {
    if (typeof header !== 'string' || !header) return null;
    let text;
    try { text = decodeURIComponent(header); } catch { text = header; }
    text = stripAnsi(text).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > MAX_SWITCH_REASON_CHARS ? text.slice(0, MAX_SWITCH_REASON_CHARS) : text;
  }

  // Messages held back during a restart go to the new agent: the mod queue keeps itself, the
  // chat pipe buffers, and a TUI gets them typed once it has had time to draw its prompt.
  function flushDeferredMessages() {
    const held = deferredMessages;
    deferredMessages = [];
    for (const message of held) {
      if (modAlive() && (message.priority || mode === 'interactive')) {
        modQueue.push(message);
      } else if (chatMode) {
        if (chat) queueChatMessage(null, { text: formatFleetMessage(message) });
      } else if (mode === 'interactive' && term) {
        const target = term;
        setTimeoutImpl(async function deliver() {
          if (term !== target || exited) return;
          if (nextTurn) {
            void nextTurn.typeMessage(target, formatFleetMessage(message), () => scrollback,
              lastSize || { cols: 120, rows: 32 }, { id: message.id, deferred: message })
              .catch(error => console.log('[agent] Deferred message not typed: ' + (error && error.message || error)))
              .finally(() => releaseHeldKeys(target));
            return;
          }
          // Without a Stop hook there is no other handoff. Retry only before the first write.
          await injectTerminalInput(target, formatFleetMessage(message), {
            interrupt: false,
            guard: async typed => {
              const allowed = await noDialog(typed);
              if (term !== target || exited) return false;
              if (!typed && (!allowed || promptDraft)) {
                setTimeoutImpl(deliver, RESTART_INPUT_DELAY_MS);
                return false;
              }
              return allowed;
            },
            wait: ms => new Promise(resolve => setTimeoutImpl(resolve, ms))
          });
        }, RESTART_INPUT_DELAY_MS);
      }
    }
  }

  /**
   * POST /agenthub/messages: the hub pushes a fleet message that should not wait for the agent's
   * next inbox poll. Where it goes depends on how the agent runs (docs/priority-messages.md):
   * the provider's in-process mod when one is alive, the chat pipe, the terminal as typed input — or
   * nowhere, in which case the hub keeps it in the inbox and tells the sender so. Delivery here
   * is the only place that knows those three channels; the hub only reads the answer.
   */
  // The provider's transcript from a byte offset, for the hub to follow a running session live
  // instead of waiting for the next 30-second upload (#111, docs/transcripts.md). Answers only
  // whole lines: the CLI may be mid-write, and a half line would be parsed as nothing and then
  // skipped for good, since the hub's next read starts after it. X-Transcript-Size lets the hub
  // see a file that got shorter than its cursor and start over.
  async function handleTranscriptRequest(request, response) {
    await signInPrivacy.flush();
    if (!tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, 401, 'unauthorized');
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    const query = new URLSearchParams((request.url || '').split('?')[1] || '');
    const from = /^\d{1,15}$/.test(query.get('from') || '0') ? Number(query.get('from') || '0') : -1;
    if (from < 0) {
      fileError(response, 400, 'invalid_offset');
      return;
    }
    const file = locateTranscript();
    const segments = [conversationHistoryFile, file].filter(Boolean).map(file => {
      try {
        const bytes = fs.statSync(file).size;
        const skip = file === transcriptFile && bytes >= gapOffset ? gapOffset : 0;
        return { file, size: bytes - skip, skip };
      } catch { return { file, size: 0 }; }
    });
    const size = segments.reduce((total, segment) => total + segment.size, 0);
    const send = (next, body) => {
      response.statusCode = 200;
      response.setHeader('Content-Type', 'application/x-ndjson');
      const projectionId = file && typeof driver.transcriptIdentity === 'function' ? driver.transcriptIdentity(file) : null;
      response.setHeader('X-Transcript-Id', segments[0]?.size ? 'agenthub-history' + (projectionId ? ':' + projectionId : '') :
        projectionId || (file ? require('node:path').basename(file) : ''));
      response.setHeader('X-Transcript-Size', String(size));
      response.setHeader('X-Transcript-Next', String(next));
      response.setHeader('Content-Length', body.length);
      response.end(body);
    };
    if (from >= size) return send(Math.min(from, size), Buffer.alloc(0));
    // The bytes at [position, position + length) of history and transcript read as one file;
    // null when a segment could not be read.
    const readAt = (position, length) => {
      const buffer = Buffer.alloc(length);
      let read = 0;
      let start = 0;
      for (const segment of segments) {
        let fd;
        try {
          if (position + read >= start + segment.size || read >= length) continue;
          fd = fs.openSync(segment.file, 'r');
          let offset = Math.max(0, position + read - start);
          while (read < length && offset < segment.size) {
            const count = fs.readSync(fd, buffer, read, Math.min(length - read, segment.size - offset), segment.skip + offset);
            if (count <= 0) break;
            read += count;
            offset += count;
          }
        } catch {
          return null;
        } finally {
          if (fd !== undefined) try { fs.closeSync(fd); } catch {}
          start += segment.size;
        }
      }
      return buffer.subarray(0, read);
    };
    const mask = text => secretMask.mask(signInPrivacy.mask(text));
    const chunk = readAt(from, Math.min(size - from, MAX_TRANSCRIPT_CHUNK));
    if (!chunk) return send(from, Buffer.alloc(0));
    let whole = chunk.length ? chunk.lastIndexOf(0x0a, chunk.length - 1) + 1 : 0;
    // Mask complete records before they leave the pod, including reads before the first upload
    // and newly projected secrets. Cursors must still count source bytes, not replacement bytes.
    secretMask.refresh();
    let body = Buffer.from(mask(chunk.subarray(0, whole).toString('utf8')));
    // A short value can expand to a longer marker. Keep the wire body within the backend's
    // 8 MiB bound without splitting a record or advancing past a record we did not return.
    while (body.length > MAX_TRANSCRIPT_CHUNK && whole > 0) {
      const shorter = chunk.lastIndexOf(0x0a, Math.floor(whole / 2)) + 1;
      const first = chunk.indexOf(0x0a) + 1;
      whole = shorter || (first < whole ? first : 0);
      body = Buffer.from(mask(chunk.subarray(0, whole).toString('utf8')));
    }
    // The first record alone is more than a page: its line does not end inside the chunk, or
    // masking alone takes it past the bound. Answering "nothing new" left the cursor in front of
    // it for good, so the Workspace stopped while the agent went on (#452).
    if (whole === 0 && (chunk.length === MAX_TRANSCRIPT_CHUNK || chunk.indexOf(0x0a) >= 0)) return sendOversized(chunk);
    send(from + whole, body);

    function sendOversized(head) {
      let end = head.indexOf(0x0a) + 1;
      for (let position = from + head.length; !end && position < size;) {
        const part = readAt(position, Math.min(size - position, 1024 * 1024));
        if (!part || !part.length) break;
        const newline = part.indexOf(0x0a);
        if (newline >= 0) end = position + newline + 1 - from;
        position += part.length;
      }
      // Still being written: the record is returned whole once its line ends.
      if (!end) return send(from, Buffer.alloc(0));
      // Read in full only up to a bound; past it the record is passed over, never sent half.
      const line = end <= MAX_OVERSIZED_RECORD ? readAt(from, end) : null;
      // Masked before it is cut: a cut through a secret would leave its first part unmasked.
      const slim = line && slimRecord(mask(line.toString('utf8')));
      const out = slim === null || slim === undefined ? Buffer.alloc(0) : Buffer.from(slim + '\n');
      send(from + end, out.length <= MAX_TRANSCRIPT_CHUNK ? out : Buffer.alloc(0));
    }
  }

  async function handleMessageRequest(request, response) {
    if (!tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, 401, 'unauthorized');
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    const raw = await readBoundedBody(request, MAX_MESSAGE_BYTES);
    if (runtimeDraining) return fileError(response, 409, 'runtime_updating');
    const message = raw && parseFleetMessage(raw);
    if (!message) {
      fileError(response, raw ? 400 : 413, raw ? 'invalid_message' : 'message_too_large');
      return;
    }
    const unavailable = reason => sendJson(response, 200, { delivered: 'unavailable', reason });
    if (waitingForFiles) return unavailable('waiting_for_files');
    if (exited) return unavailable('agent_exited');

    // A resumed CLI can be listening before it has drawn a prompt. Reuse the
    // next-turn screen and submission checks, without the peer-message wrapper.
    if (message.chatReply) {
      if (!agentReady || !term || restartReason !== null) return unavailable('agent_starting');
      if (mode !== 'interactive' || chatMode) return unavailable('not_interactive');
      const target = term;
      const size = lastSize || { cols: 120, rows: 32 };
      if (nextTurn) {
        if (nextTurn.state === 'unknown') {
          try {
            await nextTurn.waitForInputReady(target, () => attemptOutput, size, driver.startupIdleScreen);
          } catch { return unavailable('agent_starting'); }
        }
        if (term !== target || exited || runtimeDraining || activityWaitingFor) return unavailable('not_submitted');
        try {
          // `promptDraft` is not enough here: it misses a draft with a line break and one from the history, and the
          // reply was sent together with them (#1210).
          const submitted = await nextTurn.typeMessage(target, message.body, () => scrollback, size, { unlessTyped: true });
          if (submitted === null) return unavailable('person_typed');
          if (!submitted) return unavailable('not_submitted');
        } finally { releaseHeldKeys(target); }
      } else {
        if (!await injectTerminalInput(target, message.body, { interrupt: false, guard: noDialog,
          wait: ms => new Promise(resolve => setTimeoutImpl(resolve, ms)) })) return unavailable('not_submitted');
      }
      return sendJson(response, 200, { delivered: 'pty' });
    }

    if (message.id && pushReceipts.has(message.id)) {
      return sendJson(response, 200, pushReceipts.get(message.id));
    }
    function acknowledge(result) {
      if (message.id && ['pty', 'chat', 'queued-for-mod'].includes(result.delivered)) {
        pushReceipts.set(message.id, result);
        if (pushReceipts.size > 256) pushReceipts.delete(pushReceipts.keys().next().value);
      }
      sendJson(response, 200, result);
    }

    if (modNextTurn && !message.priority && nextTurn && !withoutMod()) {
      modPending = true;
      return modAlive() ? acknowledge({ delivered: 'next-turn' }) : unavailable('not_priority');
    }

    // One channel per message. A mod that is alive takes priority messages always and plain
    // ones in interactive sessions, where it can show them and hand them over with the next
    // prompt; in an autonomous run nobody types a next prompt, so a plain message stays in the
    // inbox for agent_inbox. Writing to the terminal as well would deliver it twice.
    if (modAlive() && (message.priority || mode === 'interactive')) {
      acknowledge(await queueForMod(message));
      return;
    }
    if (!message.priority) {
      if (!nextTurn || (driver.fleetNextTurn === false && !withoutMod()) || chatMode) return unavailable('not_priority');
      // Not typed now: the agent may be mid-turn or in a menu. The hub leaves the row in the
      // inbox, and the turn's end (or an idle prompt) takes it from there.
      nextTurn.accept();
      acknowledge({ delivered: 'next-turn' });
      deliverNextTurnIfIdle();
      return;
    }
    // The agent is being swapped out (an account switch): the pipe or PTY it is about to leave
    // would swallow the text, so the message waits for the one that comes up. The answer names
    // the channel it will take, since that is what the hub records.
    const restarting = restartReason !== null;
    if (chatMode) {
      if (!chat) return unavailable('agent_not_started');
      if (restarting) {
        deferredMessages.push(message);
        acknowledge({ delivered: 'chat', deferred: true });
        return;
      }
      if (message.interrupt) chat.interrupt();
      queueChatMessage(null, { text: formatFleetMessage(message) });
      acknowledge({ delivered: 'chat' });
      return;
    }
    // A -p run reads its prompt from the command line; keystrokes into its PTY reach nothing.
    if (mode !== 'interactive') return unavailable('non_interactive');
    if (!term) return unavailable('agent_not_started');
    if (restarting) {
      deferredMessages.push(message);
      acknowledge({ delivered: 'pty', deferred: true });
      return;
    }
    // Tell the queue why it should wait. The write still checks again after any pause.
    if (!await noDialog('')) return unavailable('dialog_open');
    if (nextTurn) {
      // Typed as plain keys, a message of 1 KB or more stayed in one TUI's prompt for good and
      // took another 15 s and more to arrive (#222, docs/priority-messages.md). Not taken, it
      // stays in the inbox for agent_inbox rather than counting as delivered.
      const target = term;
      let submitted = false;
      try {
        submitted = await nextTurn.typeMessage(target, formatFleetMessage(message), () => scrollback,
          lastSize || { cols: 120, rows: 32 }, { interrupt: message.interrupt, id: message.id });
      } finally {
        releaseHeldKeys(target);
      }
      if (!submitted) return unavailable('not_submitted');
      acknowledge({ delivered: 'pty' });
      return;
    }
    if (!await injectTerminalInput(term, formatFleetMessage(message), {
      interrupt: message.interrupt, guard: noDialog,
      interruptKeys: driver.interruptKeys,
      wait: ms => new Promise(resolve => setTimeoutImpl(resolve, ms))
    })) return unavailable('not_submitted');
    acknowledge({ delivered: 'pty' });
  }

  /** Writes the person's keys held while a message was typed, unless another one is typing now. */
  function releaseHeldKeys(target) {
    if (nextTurn.isTyping()) return;
    const keys = inputHeldForTyping;
    inputHeldForTyping = [];
    if (term === target && !exited) for (const data of keys) target.write(data);
  }

  function deliverNextTurnIfIdle() {
    if (!nextTurn || chatMode || exited || restartReason !== null || runtimeDraining || !agentReady) return;
    const target = term;
    nextTurn.deliverIfIdle(target, () => scrollback, lastSize || { cols: 120, rows: 32 })
      .catch(error => console.log('[agent] next-turn: delivery failed: ' + (error && error.message || error)))
      // A check that found another one typing must leave the keys to that one's end.
      .finally(() => releaseHeldKeys(target));
  }

  /**
   * POST /agenthub/turn: the agent's own turn hooks (common/fleet-turn-hook.mjs) say a prompt was
   * submitted, an approval is being asked, or the turn ended. The answer to a Stop is the text of
   * the next turn when fleet messages wait. Loopback only, with the callback token the hooks
   * already carry for their calls to the hub.
   */
  async function handleTurnRequest(request, response) {
    const address = request.socket && request.socket.remoteAddress;
    if (!isLoopback(address) || !tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, nextTurn ? 401 : 404, nextTurn ? 'unauthorized' : 'not_found');
      return;
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    const raw = await readBoundedBody(request, MAX_TURN_REPORT_BYTES);
    let body = null;
    try { body = raw && JSON.parse(raw.toString('utf8')); } catch {}
    const event = body?.event;
    if (event === 'permission-retry') {
      if (typeof body.waiting !== 'boolean' || !Number.isSafeInteger(body.seconds) || body.seconds < 0)
        return fileError(response, 400, 'invalid_event');
      const exit = body.waiting && Number.isInteger(body.curlExit) && body.curlExit >= 0 && body.curlExit <= 255
        ? ' (curl exit ' + body.curlExit + ')' : '';
      console.log('[agent] Permission retry ' + (body.waiting ? 'started' : 'ended') + ' after ' + body.seconds + 's' + exit);
      return sendJson(response, 200, {});
    }
    if (event === 'approval-request') {
      if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.id)) return fileError(response, 400, 'invalid_event');
      if (body.done === true) requestWatch.done(body.id);
      else if (Number.isSafeInteger(body.pid) && body.pid > 1) requestWatch.add(body.id, body.pid);
      return sendJson(response, 200, {});
    }
    // Autonomous runs have approval hooks too, but no interactive turn queue.
    if (!nextTurn) return fileError(response, 404, 'not_found');
    // Not a turn event: the call behind an approval request that waits at the hub, while its
    // PreToolUse hook polls and the turn keeps working.
    if (event === 'approval') {
      secretMask.refresh();
      const approval = normalizeApproval(body.approval, text => secretMask.mask(text));
      if (!approval?.id) return fileError(response, 400, 'invalid_event');
      pendingApprovals = [...pendingApprovals.filter(entry => entry.id !== approval.id), approval].slice(-MAX_PENDING_APPROVALS);
      publishActivity();
      return sendJson(response, 200, {});
    }
    if (event === 'approval-watch') {
      const watch = body.watch ?? ++approvalWatch;
      if (body.watch === undefined) approvalWatches.set(watch, { turn: approvalTurn, waitingUntil: 0 });
      const entry = approvalWatches.get(watch);
      if (!entry) return sendJson(response, 200, { watch, current: false });
      if (typeof body.waiting === 'boolean') { entry.waitingUntil = body.waiting ? now() + APPROVAL_WATCH_MS : 0; publishActivity(); }
      return sendJson(response, 200, { watch, current: entry.turn === approvalTurn, screen: Boolean(driver.terminalApprovals && terminalScreen),
        open: Boolean(terminalScreen && driver.terminalApprovals?.(detectMenu(terminalRows()))) });
    }
    if (!['prompt', 'permission', 'question', 'answered', 'stop', 'idle'].includes(event)) return fileError(response, 400, 'invalid_event');
    stallWatch?.progress();
    turnEvents++;
    completedHookTurn = false;
    if (event === 'prompt' || event === 'stop') signInPrivacy.turn(event);
    // A Stop during an update or restart is answered with nothing: the agent is about to go.
    // An interrupted/failed plugin turn is idle to viewers but is not a safe point for fleet
    // continuation. Keep that distinction instead of turning its idle report into a Stop.
    if (event === 'prompt') {
      activityPromptAt = now();
      promptDraft = false;
      // Complete before the prompt hook returns so a later question cannot be cleared by a
      // delayed callback from the previous prompt. Failure must not prevent the native turn.
      if (callback && token) {
        hubQuestionOpen = false;
        reportQuestionDialog(null);
        await hubCall('/turn-started');
      }
    }
    // No question outlives its turn.
    if (['prompt', 'stop', 'idle'].includes(event)) { approvalTurn += 1; approvalWatches.clear(); }
    if (event === 'permission' && driver.terminalApprovals) {
      watchingApproval = true;
      missingScreens = 0;
    }
    // A later question can also offer Yes and No. Its own hook owns that dialog
    // until answered, and any subsequent approval starts a new watch.
    if (['prompt', 'stop', 'idle', 'question'].includes(event)) closeTerminalWaits();
    activityIdleOverride = event === 'idle';
    activityWaitingFor = event === 'permission' ? (driver.terminalApprovals && !terminalWaits.size ? null : 'approval') : event === 'question' ? 'answer' : null;
    const asked = event === 'question' ? wholeQuestions(body.questions) : [];
    if (asked.length) secretMask.refresh();
    activityQuestions = normalizeQuestions(maskQuestions(asked, text => secretMask.mask(text)));
    if (event === 'permission') secretMask.refresh();
    activityApproval = event === 'permission' ? normalizeApproval(body.approval, text => secretMask.mask(text)) : null;
    if (['prompt', 'stop', 'idle'].includes(event)) pendingApprovals = [];
    if (event === 'question') { questionNumber += 1; openHubQuestion(asked); }
    else if (event !== 'prompt') closeHubQuestion();
    const text = event === 'idle' || (runtimeDraining && !providerTargetRequest && !providerSourceRequest) || restartReason !== null ? null : await nextTurn.turnEvent(event);
    if (event === 'stop' && body.continuing && !text) await nextTurn.turnEvent('prompt', { continued: true });
    publishActivity();
    sendJson(response, 200, text ? { text } : {});
    if (event === 'stop' && !body.continuing && !text && nextTurn.state === 'idle') completedHookTurn = true;
    if (event === 'stop' && !text) setTimeoutImpl(deliverNextTurnIfIdle, IDLE_QUIET_MS + 100);
  }

  async function handleContextClearRequest(request, response) {
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return fileError(response, 405, 'method_not_allowed');
    }
    if (!contextClear || chatMode || exited || !term || runtimeDraining || restartReason !== null)
      return fileError(response, 400, 'context_clear_unsupported');
    const raw = await readBoundedBody(request, 128 * 1024);
    if (!raw) return fileError(response, 413, 'context_clear_too_large');
    let input;
    try { input = JSON.parse(raw.toString('utf8')); } catch { return fileError(response, 400, 'invalid_follow_up'); }
    if (!input || Object.keys(input).some(key => key !== 'followUp')) return fileError(response, 400, 'invalid_follow_up');
    try { sendJson(response, 202, contextClear.schedule(input.followUp)); }
    catch (error) { fileError(response, error.message === 'context_clear_pending' ? 409 : 400, error.message); }
  }

  function headlessTerminal() {
    // Images install modules beside common/; source checkouts install them in session-agent/.
    HeadlessTerminal ||= require(require.resolve('@xterm/headless', {
      paths: [__dirname, require('node:path').join(__dirname, '..', 'session-agent')]
    })).Terminal;
    return HeadlessTerminal;
  }

  /**
   * Why the model cannot be switched right now, or null (#478). The command is typed into the
   * same input a person and the fleet type into, so it waits for the same safe point: no turn
   * running, no dialog, no draft in the prompt box. Refused rather than queued: a switch that
   * happens minutes later, between two turns nobody watched, would change the model under a
   * conversation the person has moved on in.
   */
  async function modelSwitchBlocker() {
    if (modelSwitching) return 'model_switch_pending';
    if (!agentReady) return 'agent_starting';
    if (activityWaitingFor === 'approval') return 'approval_open';
    if (activityWaitingFor === 'answer' || (typeof hubDialogTitle === 'string')) return 'question_open';
    if (contextClear && (contextClear.pending || contextClear.executing)) return 'context_clear_pending';
    const size = lastSize || { cols: 120, rows: 32 };
    if (promptDraft) return 'draft_in_prompt';
    if (nextTurn) {
      const reason = nextTurn.inputBlocker(term, size, { ignoreDraft: true });
      if (reason === 'typing') return 'message_typing';
      if (reason) return 'turn_running';
    } else if (now() - activityLastOutput < IDLE_QUIET_MS) {
      return 'turn_running';
    }
    const screen = await renderScreen(scrollback, size, headlessTerminal());
    if (detectMenu(screen)) return 'menu_open';
    if (typeof driver.modelSwitch.idleScreen === 'function' && !driver.modelSwitch.idleScreen(screen)) return 'turn_running';
    return null;
  }

  async function runModelSwitch(model) {
    const target = term;
    const size = lastSize || { cols: 120, rows: 32 };
    const Terminal = headlessTerminal();
    const base = scrollback.slice(-MODEL_SWITCH_RENDER_BYTES);
    let added = '';
    const tap = data => { added += data; if (added.length > MAX_BUFFER) added = added.slice(-MAX_BUFFER); };
    const assertTarget = () => {
      if (term !== target || exited || restartReason !== null || runtimeDraining) throw new ModelSwitchError('agent_restarted');
    };
    const wait = ms => new Promise(resolve => setTimeoutImpl(resolve, ms));
    const tools = {
      type: async text => { assertTarget(); if (!await injectTerminalInput(target, text, { wait, guard: noDialog })) throw new ModelSwitchError('menu_open'); },
      keys: async data => { assertTarget(); target.write(data); },
      before: () => renderLines(base, size, Terminal),
      lines: () => renderLines(base + added, size, Terminal),
      screen: () => renderScreen(base + added, size, Terminal),
      catalog: () => modelCatalog.get(),
      env, home, fs
    };
    outputTaps.add(tap);
    try {
      const confirmed = await switchModel(driver.modelSwitch, model, tools, { now, wait });
      models?.reset(now(), model);
      return confirmed;
    }
    finally { outputTaps.delete(tap); }
  }

  // Runs `work` as the next safe-point action, so the person's keys are held while it types (the
  // way they are for a fleet message) and nothing else is typed in between. A CLI that reports no
  // turns has no such scheduler; there the blocker check right before is all there is.
  function atSafePoint(work) {
    if (!nextTurn) return work();
    return new Promise((resolve, reject) => {
      let started = false;
      let cancelled = false;
      const timer = setTimeoutImpl(() => {
        if (started) return;
        cancelled = true;
        reject(new ModelSwitchError('turn_running'));
      }, MODEL_SWITCH_START_MS);
      nextTurn.scheduleAtSafePoint(async () => {
        if (cancelled) return false;
        started = true;
        clearTimeoutImpl(timer);
        try { resolve(await work()); } catch (error) { reject(error); }
        // No turn was started: the scheduler goes back to idle.
        return false;
      }, { atStart: nextTurn.state === 'unknown', ignoreDraft: true });
      deliverNextTurnIfIdle();
    });
  }

  /**
   * POST /agenthub/model {model}: switches the running CLI to `model` with its own command and
   * answers once the CLI confirmed it (#478, docs/design/live-model-switch.md). 409 with the
   * reason while that is not safe, 422 when the CLI refused the id, 504 when it never confirmed.
   */
  async function handleModelSwitchRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return fileError(response, 405, 'method_not_allowed');
    }
    if (!driver.modelSwitch || chatMode || mode !== 'interactive') return fileError(response, 400, 'model_switch_unsupported');
    if (exited || !term || restartReason !== null || runtimeDraining) return fileError(response, 409, 'agent_not_running');
    const raw = await readBoundedBody(request, 4 * 1024);
    if (!raw) return fileError(response, 413, 'request_too_large');
    let model;
    try {
      const input = JSON.parse(raw.toString('utf8'));
      if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'model')) throw new Error();
      model = input.model;
    } catch { return fileError(response, 400, 'invalid_model'); }
    if (typeof model !== 'string' || !MODEL_ID.test(model)) return fileError(response, 400, 'invalid_model');
    const blocker = await modelSwitchBlocker();
    if (blocker) return fileError(response, 409, blocker);
    modelSwitching = true;
    try {
      const result = await atSafePoint(() => runModelSwitch(model));
      console.log('[agent] Model switched to ' + model);
      // The hub stores the model now, but this pod's environment still holds the one it started
      // with, and an agent restart inside the pod (an account switch, a resume fallback) builds
      // its command from that: a CLI that reads its model at start would come back on the old
      // one while the Workspace shows the new one. The next restart starts from what the hub
      // stores.
      env.AGENTHUB_MODEL_NAME = model;
      agentEnv.AGENTHUB_MODEL_NAME = model;
      if (typeof driver.modelSwitch.childEnv === 'function') Object.assign(agentEnv, driver.modelSwitch.childEnv(model));
      sendJson(response, 200, { model, confirmation: secretMask.mask(result.confirmation || '').slice(0, 200) });
    } catch (error) {
      const code = error instanceof ModelSwitchError ? error.code : 'model_switch_failed';
      console.warn('[agent] Model switch to ' + model + ' failed: ' + code);
      const status = code === 'model_refused' || code === 'model_switch_wrong_model' ? 422
        : code === 'model_switch_not_confirmed' || code === 'model_picker_not_shown' ? 504
        : code === 'invalid_model' || code === 'model_not_in_catalog' || code === 'model_name_ambiguous' ? 400
        : code === 'model_switch_failed' ? 500 : 409;
      const detail = error instanceof ModelSwitchError && error.detail ? secretMask.mask(String(error.detail)).slice(0, 200) : undefined;
      sendJson(response, status, { error: code, ...(detail ? { detail } : {}) });
    } finally {
      modelSwitching = false;
    }
  }

  function parseFleetMessage(raw) {
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.body !== 'string' || !parsed.body.trim()) return null;
    const text = field => typeof parsed[field] === 'string' && parsed[field] ? parsed[field] : null;
    const message = typedMessage({
      id: text('id') || '',
      from: text('from'),
      fromTitle: text('fromTitle'),
      body: parsed.body,
      ...(parsed.chatReply === true ? { chatReply: true } : {}),
      priority: parsed.priority === true,
      interrupt: parsed.interrupt === true
    });
    return message.body.trim() ? message : null;
  }

  /**
   * Hands a message to the mod. A plain one is answered at once: it waits for the turn's end
   * by design. A priority one is answered once the mod reports whether it reached the running
   * conversation (#390): the hub marks the row delivered on this answer, and a message the mod
   * could not place would otherwise be gone from agent_inbox too. Not taken in time, it leaves
   * the queue and stays in the inbox; taken but not acknowledged, it is the mod's.
   */
  function queueForMod(message) {
    const queued = { delivered: 'queued-for-mod' };
    if (!message.priority || !message.id) {
      modQueue.push(message);
      return Promise.resolve(queued);
    }
    return new Promise(resolve => {
      let settled = false;
      const settle = answer => {
        if (settled) return;
        settled = true;
        if (modAcks.get(message.id) === ack) modAcks.delete(message.id);
        resolve(answer);
      };
      const ack = outcome => settle(outcome === 'failed' ? { delivered: 'unavailable', reason: 'mod_not_injected' } : queued);
      modAcks.set(message.id, ack);
      modQueue.push(message);
      setTimeoutImpl(() => {
        const index = modQueue.indexOf(message);
        if (index < 0) return settle(queued);
        modQueue.splice(index, 1);
        settle({ delivered: 'unavailable', reason: 'mod_not_polling' });
      }, MOD_ACK_MS);
    });
  }

  function modAlive() {
    return Boolean(modToken) && now() - lastModHeartbeat < MOD_HEARTBEAT_TTL_MS;
  }

  /**
   * The in-process mod's side: GET /agenthub/mod/inbox hands over and clears the queue, POST
   * /agenthub/mod/heartbeat only says "still here", POST /agenthub/mod/ack reports what became
   * of priority messages, POST /agenthub/mod/limit relays a rate-limit
   * reading to the hub (docs/account-limits.md). All are loopback-only and carry the mod
   * token, not the callback token: the hub's token never reaches the agent process, and the
   * mod's token never leaves the pod.
   */
  async function handleModRequest(request, response, requestPath) {
    if (!modToken) {
      fileError(response, 404, 'not_found');
      return;
    }
    const address = request.socket && request.socket.remoteAddress;
    const header = String(request.headers['authorization'] || '');
    const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (!isLoopback(address) || !secretMatches(modToken, bearer)) {
      fileError(response, 401, 'unauthorized');
      return;
    }
    lastModHeartbeat = now();
    if (requestPath === '/agenthub/mod/heartbeat') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        fileError(response, 405, 'method_not_allowed');
        return;
      }
      response.statusCode = 204;
      response.end();
      return;
    }
    if (requestPath === '/agenthub/mod/take') {
      if (!modNextTurn || !nextTurn) return fileError(response, 404, 'not_found');
      if (request.method !== 'POST') return fileError(response, 405, 'method_not_allowed');
      if (runtimeDraining || restartReason !== null || contextClear?.executing || takingForMod)
        return fileError(response, 409, 'not_ready');
      if (!modPending && request.headers['x-agenthub-explicit'] !== '1') return sendJson(response, 200, { messages: [] });
      takingForMod = true;
      // Clear before the await so a concurrent announcement survives this take.
      modPending = false;
      try {
        const messages = await nextTurn.takeForMod();
        if (messages.length) modPending = true;
        return sendJson(response, 200, { messages });
      } catch {
        modPending = true;
        return fileError(response, 503, 'inbox_unavailable');
      } finally {
        takingForMod = false;
      }
    }
    if (requestPath === '/agenthub/mod/ack') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        fileError(response, 405, 'method_not_allowed');
        return;
      }
      const raw = await readBoundedBody(request, MAX_MOD_ACK_BYTES);
      let parsed = null;
      try { parsed = raw && JSON.parse(raw.toString('utf8')); } catch {}
      if (!parsed || !Array.isArray(parsed.results)) {
        fileError(response, raw ? 400 : 413, raw ? 'invalid_ack' : 'ack_too_large');
        return;
      }
      // Only ids an answer still waits for are accepted; the mod keeps the rest.
      const accepted = [];
      for (const entry of parsed.results) {
        const ack = entry && typeof entry.id === 'string' ? modAcks.get(entry.id) : undefined;
        if (!ack) continue;
        ack(entry.outcome === 'failed' ? 'failed' : 'taken');
        accepted.push(entry.id);
      }
      sendJson(response, 200, { accepted });
      return;
    }
    if (requestPath === '/agenthub/mod/limit') {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        fileError(response, 405, 'method_not_allowed');
        return;
      }
      const raw = await readBoundedBody(request, MAX_LIMIT_REPORT_BYTES);
      const report = raw && parseLimitReport(raw);
      if (!report) {
        fileError(response, raw ? 400 : 413, raw ? 'invalid_report' : 'report_too_large');
        return;
      }
      // The mod reports once per window and reset; this is the belt to that brace, so a mod
      // that reloaded mid-session does not make the hub mark the same window twice.
      const key = report.kind + '|' + (report.resetsAt || '');
      if (!forwardedLimits.has(key)) {
        forwardedLimits.add(key);
        void reportLimit({ source: 'mod', ...report });
      }
      sendJson(response, 202, { accepted: true });
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      fileError(response, 405, 'method_not_allowed');
      return;
    }
    if (runtimeDraining) return fileError(response, 409, 'runtime_updating');
    // Reserve the fresh conversation's first input for its own handover.
    if (contextClear && contextClear.executing) return sendJson(response, 200, { messages: [] });
    const messages = modQueue;
    if (chatMode) outstandingRuntimeTurns += messages.length;
    modQueue = [];
    sendJson(response, 200, { messages, ...(modPending ? { hubPending: true } : {}) });
  }

  function parseLimitReport(raw) {
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    const kind = typeof parsed.kind === 'string' && parsed.kind.trim() ? parsed.kind.trim().slice(0, 64) : null;
    const percentUsed = typeof parsed.percentUsed === 'number' && Number.isFinite(parsed.percentUsed) ? parsed.percentUsed : null;
    if (!kind && percentUsed === null) return null;
    return { kind: kind || 'unknown', percentUsed, resetsAt: toIso(parsed.resetsAt) };
  }

  function isLoopback(address) {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  function providerNativeState() {
    const file = locateTranscript();
    let nativeId = null, raw = '';
    if (file) {
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const bytes = Buffer.alloc(Math.min(fs.statSync(file).size, MAX_BUFFER));
          const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
          raw = bytes.subarray(0, count).toString('utf8');
        } finally { fs.closeSync(fd); }
        nativeId = raw ? (typeof driver.nativeIdentity === 'function' ? driver.nativeIdentity({ file, env, home, fs }) : require('node:path').basename(file)) : null;
      } catch { nativeId = null; }
    }
    const prompt = env.AGENTHUB_PROMPT || '';
    return { ready: agentReady && !exited && restartReason === null,
      nativeId, requestId: providerSourceRequest || (providerTargetReleased ? null : providerTargetRequest), draining: runtimeDraining,
      stopped: providerNativeStopped, markerSeen: Boolean(providerTargetRequest && prompt && raw.includes(JSON.stringify(prompt).slice(1, -1))) };
  }

  function terminalAvailable() {
    return !(runtimeDraining || modelSwitching || providerShells.size || !agentReady || exited || restartReason !== null || persisting || activityWaitingFor ||
            hubQuestionOpen || contextClear?.pending || takingForMod || modQueue.length || deferredMessages.length ||
            !nextTurn);
  }

  async function handleProviderSwitchRequest(request, response) {
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (mode !== 'interactive' || chatMode || driver.supportsProviderSwitch !== true)
      return fileError(response, 400, 'provider_switch_unsupported');
    if (request.method === 'GET') return sendJson(response, 200, providerNativeState());
    if (!['POST', 'DELETE'].includes(request.method)) return fileError(response, 405, 'method_not_allowed');
    const raw = await readBoundedBody(request, 2048);
    let body; try { body = raw && JSON.parse(raw.toString('utf8')); } catch {}
    if (!body || !/^[0-9a-f-]{36}$/i.test(body.requestId || '')) return fileError(response, 400, 'invalid_switch_request');
    if (request.method === 'DELETE') {
      if (providerStopping || (providerTargetRequest && !providerTargetReleased) ||
          (providerSourceRequest && providerSourceRequest !== body.requestId) || (runtimeDraining && !providerSourceRequest))
        return fileError(response, 409, 'switch_not_cancellable');
      providerSourceRequest = null; runtimeDraining = false; nextTurn?.suspend(false); nextTurn?.accept(); publishActivity();
      return sendJson(response, 200, { cancelled: true });
    }
    if (body.action === 'stop') {
      if (providerSourceRequest !== body.requestId || !Array.isArray(driver.providerSwitchExitKeys))
        return fileError(response, 409, 'source_stop_not_reserved');
      if (!providerStopPromise) {
        providerStopPromise = (async () => {
          if (!providerStopping) {
            providerStopping = true;
            // The native quit path runs CLI cleanup/exporters before the pod is removed.
            // There is deliberately no force kill or replay of an uncertain stop request.
            for (const keys of driver.providerSwitchExitKeys) {
              term.write(keys);
              // Separate text from Enter so native paste detection cannot swallow submission.
              await new Promise(resolve => setTimeoutImpl(resolve, 150));
            }
          }
          if (!providerNativeStopped) await new Promise((resolve, reject) => {
            let timer;
            const finish = () => { clearTimeoutImpl(timer); resolve(); };
            timer = setTimeoutImpl(() => { providerExitWaiters.delete(finish); reject(new Error('source_stop_unconfirmed')); }, 45_000);
            providerExitWaiters.add(finish);
          });
          await new Promise(resolve => flushCredentialWatcher(resolve));
          await new Promise((resolve, reject) => persistAll(error => error ? reject(error) : resolve(), true));
          await new Promise((resolve, reject) => postUsage(error => error ? reject(error) : resolve(), true));
        })().catch(error => { providerStopPromise = null; throw error; });
      }
      try { await providerStopPromise; }
      catch { return fileError(response, 503, 'source_stop_unconfirmed'); }
      return sendJson(response, 200, { ...providerNativeState(), checkpointed: true });
    }
    if (body.action === 'prepare') {
      if ((providerTargetRequest && !providerTargetReleased) || (providerSourceRequest && providerSourceRequest !== body.requestId))
        return fileError(response, 409, 'switch_already_pending');
      if (!providerSourceRequest) {
        if (!terminalAvailable() || !await nextTurn.canQuiesce(term, () => scrollback, lastSize) || !terminalAvailable()) {
          // Record guard state, never draft text or native screen contents, for held operations.
          console.log('[agent] Provider source safe point held: ' + JSON.stringify({
            draining: runtimeDraining, modelSwitching, shells: providerShells.size, ready: agentReady,
            exited, restarting: restartReason !== null, persisting, waitingFor: activityWaitingFor,
            question: hubQuestionOpen, contextClear: Boolean(contextClear?.pending),
            modMessages: modQueue.length, deferredMessages: deferredMessages.length,
            input: nextTurn?.inputBlocker(term, lastSize) ?? 'no_next_turn'
          }));
          return fileError(response, 409, 'source_not_at_safe_point');
        }
        // Rendering yields: another maintenance request may have reserved the terminal meanwhile.
        if (runtimeDraining || modelSwitching || providerShells.size || providerSourceRequest || contextClear?.pending)
          return fileError(response, 409, 'source_not_at_safe_point');
        if (!statePut || stateWithheld || !providerNativeState().nativeId) return fileError(response, 409, 'source_archive_unavailable');
        providerSourceRequest = body.requestId; runtimeDraining = true; nextTurn.suspend(true); publishActivity();
      }
    } else if (['checkpoint', 'release'].includes(body.action)) {
      if (body.action === 'release' && providerTargetReleased && providerTargetRequest === body.requestId) {
        if (!providerSourceRequest) nextTurn?.accept();
        return sendJson(response, 200, { ...providerNativeState(), checkpointed: true });
      }
      const state = providerNativeState();
      if (!statePut || stateWithheld || providerTargetRequest !== body.requestId || !state.ready || !state.nativeId || !state.markerSeen ||
          (body.nativeId && body.nativeId !== state.nativeId)) return fileError(response, 409, 'handover_not_confirmed');
    } else return fileError(response, 400, 'invalid_switch_action');
    return persistAll(error => {
      if (error || stateWithheld) return fileError(response, 503, 'provider_state_upload_failed');
      if (body.action === 'release') { providerTargetReleased = true; runtimeDraining = false; nextTurn?.suspend(false); nextTurn?.accept(); publishActivity(); }
      sendJson(response, 200, { ...providerNativeState(), checkpointed: true });
    }, true);
  }

  function handleHttpRequest(request, response) {
    const requestPath = (request.url || '').split('?')[0];
    if (requestPath === '/agenthub/repository-checkpoint') return (async () => {
      if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
      if (request.method !== 'POST') return fileError(response, 405, 'method_not_allowed');
      const raw = await readBoundedBody(request, 400000);
      let body; try { body = raw && JSON.parse(raw.toString('utf8')); } catch {}
      if (!body || !Array.isArray(body.repositories) || typeof body.credentials !== 'string')
        return fileError(response, 400, 'invalid_repository_request');
      const manifest = await require('./repository-checkpoint').inspect(
        env.AGENTHUB_WORKSPACE_ROOT || '/workspace', body.repositories, body.credentials);
      sendJson(response, 200, manifest);
    })().catch(() => { if (!response.headersSent) fileError(response, 409, 'repository_checkpoint_unavailable'); });
    if (requestPath === '/agenthub/diff') return handleDiffRequest(request, response);
    if (requestPath === '/agenthub/commands') return handleCommandsRequest(request, response);
    if (requestPath === '/agenthub/models') return handleModelsRequest(request, response);
    if (requestPath === '/agenthub/attachments') return handleAttachmentRequest(request, response);
    if (requestPath === '/agenthub/provider-switch') return handleProviderSwitchRequest(request, response)
      .catch(() => { if (!response.headersSent) fileError(response, 503, 'provider_switch_unavailable'); });
    if (requestPath === '/agenthub/runtime-drain') return (async () => {
      if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
      if (request.method === 'DELETE') {
        if (providerSourceRequest || (providerTargetRequest && !providerTargetReleased)) return fileError(response, 409, 'provider_switch_pending');
        runtimeDraining = false;
        return sendJson(response, 200, { draining: false });
      }
      if (request.method !== 'POST') return fileError(response, 405, 'method_not_allowed');
      // A quiet terminal or a startup prompt alone cannot prove a turn finished. Use the same
      // draft, open-dialog and pending-input checks as a provider change after a Stop hook.
      const confirmed = request.headers['x-agent-confirmed-pause'] === '1';
      const terminalIdle = !confirmed && !chatMode && request.headers['x-agent-idle-pause'] === '1' &&
        completedHookTurn && terminalAvailable() && await nextTurn.canQuiesce(term, () => scrollback, lastSize) &&
        // A fleet message can arrive while the terminal checks its prompt. No await before reservation.
        terminalAvailable() && completedHookTurn && !pendingApprovals.length && !promptDraft;
      if (exited || restartReason !== null || runtimeDraining || modelSwitching || providerSourceRequest ||
          (!confirmed && !terminalIdle && (!chatMode || !chat || outstandingRuntimeTurns || pendingChatDeliveries ||
            takingForMod || modQueue.length || deferredMessages.length || persisting)))
        return fileError(response, 409, 'runtime_busy_or_unsupported');
      runtimeDraining = true;
      // A caller that times out before the upload finishes must not strand input.
      response.once?.('close', () => { if (!response.writableEnded) runtimeDraining = false; });
      // Confirm the current conversation is durable before the hub removes this process.
      return persistAll(error => {
        if (error) {
          runtimeDraining = false;
          return fileError(response, 503, 'runtime_state_upload_failed');
        }
        if (!runtimeDraining) return fileError(response, 409, 'runtime_drain_cancelled');
        sendJson(response, 200, { draining: true });
      }, true);
    })().catch(() => { if (!response.headersSent) fileError(response, 409, 'runtime_busy_or_unsupported'); });
    if (runtimeDraining && requestPath.startsWith('/agenthub/credentials'))
      return fileError(response, 409, 'runtime_updating');
    if (requestPath === '/agenthub/credentials') return handleCredentialRequest(request, response);
    if (requestPath === '/agenthub/credentials/refresh') return handleCredentialRequest(request, response, true);
    if (requestPath === '/agenthub/git-credentials') return handleGitCredentialRequest(request, response);
    if (requestPath === '/agenthub/stop-run') {
      if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
      if (request.method === 'GET') return sendJson(response, 200, { canStop: mode !== 'interactive' && !!term && !exited && !shuttingDown });
      if (request.method !== 'POST') return fileError(response, 405, 'method');
      const id = request.headers['x-stop-id'];
      const launch = env.AGENTHUB_RUN_UID || env.AGENTHUB_MODEL_LAUNCH;
      if (!launch || request.headers['x-agent-launch'] !== launch ||
          (env.AGENTHUB_RUN_UID && request.headers['x-agent-pod'] !== env.AGENTHUB_POD_UID) ||
          !/^[a-f0-9]{32}$/.test(id)) return fileError(response, 409, 'run_changed');
      if (!stopId) {
        if (mode === 'interactive' || !term || exited || shuttingDown || runtimeDraining ||
            restartReason !== null || !(finishStop = require('./stop-run').stopRun(term)))
          return fileError(response, 409, 'run_unavailable');
        stopId = id;
        runtimeDraining = true;
      }
      if (id !== stopId) return fileError(response, 409, 'already_stopping');
      return sendJson(response, 200, { stopId });
    }
    if (requestPath === '/agenthub/messages') return handleMessageRequest(request, response);
    if (requestPath === '/agenthub/transcript') return handleTranscriptRequest(request, response);
    if (requestPath === '/agenthub/context-clear') return handleContextClearRequest(request, response);
    if (requestPath === '/agenthub/model') return handleModelSwitchRequest(request, response);
    if (requestPath === '/agenthub/turn') return handleTurnRequest(request, response);
    if (requestPath === '/agenthub/mod/inbox' || requestPath === '/agenthub/mod/take' || requestPath === '/agenthub/mod/heartbeat' ||
        requestPath === '/agenthub/mod/ack' || requestPath === '/agenthub/mod/limit') {
      return handleModRequest(request, response, requestPath);
    }
    return handleFileRequest(request, response);
  }

  async function handleDiffRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return fileError(response, 405, 'method_not_allowed');
    }
    const comparison = new URL(request.url, 'http://example.com').searchParams.get('comparison') || 'base';
    if (!['base', 'head'].includes(comparison)) return fileError(response, 400, 'invalid_comparison');
    try { sendJson(response, 200, await workspaceDiff(comparison)); }
    catch { fileError(response, 503, 'diff_unavailable'); }
  }

  // Read from disk on every request rather than cached: a skill the library sync or the agent
  // itself adds mid-session is one the CLI may already offer, and the scan is bounded.
  function handleCommandsRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return fileError(response, 405, 'method_not_allowed');
    }
    if (!driver.slashCommands) return sendJson(response, 200, { agent: driver.name, commands: [], truncated: false });
    try {
      sendJson(response, 200, { agent: driver.name, ...listSlashCommands(driver.slashCommands, { env, home, cwd, fs }) });
    } catch {
      fileError(response, 503, 'commands_unavailable');
    }
  }

  // GET /agenthub/models[?refresh=1]: the hub's proxy for owners and collaborators. A refresh
  // starts a second CLI process under the account, which is why only the hub's token may ask.
  async function handleModelsRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return fileError(response, 405, 'method_not_allowed');
    }
    const refresh = new URL(request.url, 'http://example.com').searchParams.get('refresh') === '1';
    try { sendJson(response, 200, await modelCatalog.get({ refresh })); }
    catch { fileError(response, 503, 'models_unavailable'); }
  }

  // One probe shortly after start, reported to the hub, so the new-session dialog knows this
  // account's models before anyone opens a picker. Delayed past the CLI's own start, which reads
  // and may refresh the same login files.
  function pushModelCatalog() {
    modelCatalog.get().then(catalog => fetchImpl(callback + '/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Token': token },
      body: JSON.stringify(catalog)
    })).then(result => {
      console.log('[agent] Models: ' + (result && result.ok ? 'reported' : 'report refused (' + (result && result.status) + ')'));
    }).catch(error => console.log('[agent] Models: report failed (' + (error && error.message) + ')'));
  }

  /**
   * POST /agenthub/attachments: files the person attached in the Workspace composer or pasted into
   * the agent terminal of a terminal-transport session (#148). They are materialized exactly as a
   * chat-mode attachment is, and the answer is the path each one has to be pasted as: every pinned
   * CLI turns a pasted path to an image into an image of its own ("[Image #1]") and sends it to the
   * model as image content (docs/terminal-clipboard.md). The browser pastes the paths itself, ahead
   * of the message text, so the bytes keep the single order of the one terminal connection.
   */
  async function handleAttachmentRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    if (!tokenMatches(request.headers['x-agent-token'])) return fileError(response, 401, 'unauthorized');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return fileError(response, 405, 'method_not_allowed');
    }
    // A chat-mode turn carries its attachments in the message, with a delivery receipt.
    if (chatMode) return fileError(response, 409, 'chat_transport');
    if (exited) return fileError(response, 409, 'agent_exited');
    if (runtimeDraining) return fileError(response, 409, 'runtime_updating');
    const raw = await readBoundedBody(request, MAX_ATTACHMENT_REQUEST_BYTES);
    if (!raw) return fileError(response, 413, 'request_too_large');
    let fileIds;
    try { fileIds = JSON.parse(raw.toString('utf8')).fileIds; } catch { return fileError(response, 400, 'invalid_request'); }
    let records;
    try {
      records = await attachmentMaterializer.materialize(fileIds);
    } catch (error) {
      return fileError(response, error && error.message === 'attachment_batch_invalid' ? 400 : 502, 'attachment_delivery_failed');
    }
    const attachments = [];
    try {
      for (const file of records) {
        const pastePath = attachmentPath(file);
        if (!TERMINAL_PATH.test(pastePath)) return fileError(response, 422, 'attachment_path_unsafe');
        attachments.push({ id: file.id, name: file.name, mimeType: file.mimeType, size: file.size, path: pastePath });
      }
    } catch {
      return fileError(response, 502, 'attachment_delivery_failed');
    }
    sendJson(response, 200, { attachments });
  }

  function handleShell(socket) {
    if (providerSourceRequest || (providerTargetRequest && !providerTargetReleased)) {
      safeSend(socket, '\r\n[agent] Provider replacement is pending; shell input is reserved.\r\n');
      try { socket.close(1013); } catch {}
      return;
    }
    providerShells.add(socket);
    let shell;
    try {
      shell = pty.spawn('bash', ['-l'], {
        name: 'xterm-256color', cols: 120, rows: 32, cwd, env
      });
    } catch (error) {
      providerShells.delete(socket);
      safeSend(socket, '\r\n[agent] Failed to start shell: ' + (error && error.message) + '\r\n');
      try { socket.close(1011); } catch {}
      return;
    }

    shell.onData(data => safeSend(socket, data));
    shell.onExit(() => { try { socket.close(1000); } catch {} });
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.type === 'input' && typeof message.data === 'string') {
        shell.write(message.data);
      } else if (message.type === 'resize' && message.cols > 0 && message.rows > 0) {
        try { shell.resize(message.cols, message.rows); } catch {}
      }
    });
    const cleanup = () => { providerShells.delete(socket); try { shell.kill(); } catch {} };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  function tokenMatches(requestToken) {
    return secretMatches(token, requestToken);
  }

  function secretMatches(secret, requestToken) {
    if (!secret || typeof requestToken !== 'string') return false;
    const expected = Buffer.from(secret);
    const received = Buffer.from(requestToken);
    const length = Math.max(expected.length, received.length, 1);
    const left = Buffer.alloc(length);
    const right = Buffer.alloc(length);
    expected.copy(left);
    received.copy(right);
    return expected.length === received.length && crypto.timingSafeEqual(left, right);
  }

  function sendJson(response, status, value) {
    const body = JSON.stringify(value);
    response.statusCode = status;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.end(body);
  }

  function fileError(response, status, code) {
    sendJson(response, status, { error: code });
  }

  // One "bytes=" range, or null for the whole file — a malformed or multi-range header is
  // answered in full, which RFC 9110 permits and the backend handles either way.
  function parseByteRange(header) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(typeof header === 'string' ? header.trim() : '');
    if (!match || (match[1] === '' && match[2] === '')) return null;
    if (match[1] === '') return { suffix: Number(match[2]) };
    const start = Number(match[1]);
    const end = match[2] === '' ? null : Number(match[2]);
    if (!Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end < start)))
      return null;
    return { start, end };
  }

  async function handleFileRequest(request, response) {
    const requestPath = (request.url || '').split('?')[0];
    const match = /^\/agenthub\/files\/([a-f0-9]{32})$/.exec(requestPath);
    if (!match) {
      fileError(response, 404, 'not_found');
      return;
    }
    if (!tokenMatches(request.headers['x-agent-token'])) {
      fileError(response, 401, 'unauthorized');
      return;
    }

    const id = match[1];
    try {
      if (request.method === 'PUT') {
        const name = request.headers['x-agent-file-name'];
        if (typeof name !== 'string' || !name) {
          fileError(response, 400, 'invalid_file_name');
          return;
        }
        const declaredLength = Number.parseInt(request.headers['content-length'] || '', 10);
        if (Number.isFinite(declaredLength) && declaredLength > fileMaxBytes) {
          fileError(response, 413, 'file_too_large');
          request.resume();
          return;
        }
        const stored = await fileStore.put(id, name, request, fileMaxBytes);
        sendJson(response, 201, { id: stored.id, name: stored.name, size: stored.size });
        return;
      }

      if (request.method === 'HEAD') {
        const metadata = await fileStore.head(id);
        if (!metadata) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.statusCode = 200;
        response.setHeader('Content-Length', metadata.size);
        response.setHeader('X-Agent-File-Name', metadata.name);
        response.end();
        return;
      }

      if (request.method === 'GET') {
        // The backend asks for one range when the Files pane seeks in a video on a pod-backed
        // file. Without this every seek streamed the file from its first byte to the backend,
        // which discarded everything before the offset.
        const range = parseByteRange(request.headers.range);
        const opened = await fileStore.open(id, range);
        if (!opened) {
          fileError(response, 404, 'file_not_found');
          return;
        }
        if (opened.unsatisfiable) {
          response.statusCode = 416;
          response.setHeader('Content-Range', `bytes */${opened.size}`);
          response.end();
          return;
        }
        response.setHeader('Accept-Ranges', 'bytes');
        response.setHeader('Content-Type', 'application/octet-stream');
        response.setHeader('X-Agent-File-Name', opened.name);
        if (opened.range) {
          response.statusCode = 206;
          response.setHeader('Content-Range',
            `bytes ${opened.range.start}-${opened.range.end}/${opened.size}`);
          response.setHeader('Content-Length', opened.range.end - opened.range.start + 1);
        } else {
          response.statusCode = 200;
          response.setHeader('Content-Length', opened.size);
        }
        opened.stream.on('error', () => response.destroy());
        opened.stream.pipe(response);
        return;
      }

      if (request.method === 'DELETE') {
        await fileStore.remove(id);
        response.statusCode = 204;
        response.end();
        return;
      }

      response.setHeader('Allow', 'PUT, GET, HEAD, DELETE');
      fileError(response, 405, 'method_not_allowed');
    } catch (error) {
      const code = error instanceof LocalFileError ? error.code : 'file_io_failed';
      const status = code === 'file_too_large' ? 413
        : code === 'invalid_file_name' || code === 'invalid_file_id' ? 400
          : code === 'managed_root_escape' ? 409 : 500;
      fileError(response, status, code);
    }
  }

  // A resumed session runs in a fresh pod, so the buffer every client is replayed on
  // connect would start empty and the conversation so far would look lost. Seed it from
  // the copy the hub kept before starting the agent, so the history is there for the
  // first client and stays part of what we persist from here on.
  restoreScrollback(() => catchUpTranscript(() => {
    if (!waitingForFiles) return startAgent(true);
    void require('./start-files').waitForStartFiles({
      url: callback + '/start-files', headers: { ...hubHeaders, 'X-Agent-Launch': env.AGENTHUB_MODEL_LAUNCH },
      fetch: fetchImpl, materializer: attachmentMaterializer, later: setTimeoutImpl,
      failed: () => handleAgentExit(1),
      stopped: () => shuttingDown, paused: () => runtimeDraining,
      format(records, missing) {
        const text = [
          missing.length ? '[Files missing at start] ' + JSON.stringify(missing) : '',
          env.AGENTHUB_PROMPT
        ].filter(Boolean).join('\n');
        return records.length ? attachmentPrompt(text, records.map(file => ({
          ...file, localPath: attachmentPath(file), visualDelivery: attachmentDelivery()
        }))) : text;
      },
      launch(prompt) {
        env.AGENTHUB_PROMPT = prompt;
        waitingForFiles = false;
        startAgent(false);
      }
    }).catch(() => handleAgentExit(1));
  }));

  // An idle agent's waiting messages, once the screen has been still long enough to tell.
  if (nextTurn) setIntervalImpl(deliverNextTurnIfIdle, 1_000);

  if (stallWatch) {
    let checkingStall = false;
    setIntervalImpl(() => {
      const busy = stallBusy();
      stallWatch.busy(busy);
      if (!busy || checkingStall || !terminalScreen) return;
      checkingStall = true;
      // Through the write queue, so the rows include everything the PTY has sent so far.
      new Promise(resolve => terminalScreen.write('', resolve))
        .then(() => {
          const rows = terminalRows();
          const screen = driver.progressScreen(rows);
          if (screen) stallProgress = screen.key;
          stallWatch.observe(screen && { key: screen.key + '\n' + transcriptMark(), reconnecting: screen.reconnecting });
          const minutes = mode === 'interactive' ? null : stallWatch.takeInterrupt();
          if (minutes !== null) interruptStalledTurn(minutes);
          publishActivity();
        })
        .catch(() => {})
        .finally(() => { checkingStall = false; });
    }, STALL_CHECK_MS);
  }

  let ticksSinceUrlRefresh = 0;
  setIntervalImpl(() => {
    if (!exited) persistAll();
    if (++ticksSinceUrlRefresh >= URL_REFRESH_EVERY_TICKS) {
      ticksSinceUrlRefresh = 0;
      refreshArtifactUrls();
    }
  }, 30_000);

  // Keeps the local skill directory in line with the library while the session runs, so a skill
  // another session saved is listed by the agent without a restart — the agent uses what its
  // skill directory lists and rarely thinks of searching. A poll rather than a push from the hub: the
  // pod already talks to the hub on its own schedule and nothing has to reach into it, and with
  // the ETag an unchanged library costs one small request per interval.
  // Discover even without a viewer: a coordinator can clear between persistence ticks.
  if (typeof driver.findTranscript === 'function') {
    setIntervalImpl(() => { if (!exited) { const file = locateTranscript(); void models?.check(file); void accountWatch?.check(file); } }, 1000);
  }

  const skillsSyncMs = skillsSyncIntervalMs(env);
  if (skillsSyncMs > 0 && callback && token) {
    const skills = require('./skills');
    const pullSkillsImpl = supplied.pullSkills || skills.pullSkills;
    let pullingSkills = false;
    let lastSkillsError = '';
    let lastSkillsKept = '';
    let skillsEtag = null;
    setIntervalImpl(() => {
      if (exited || pullingSkills) return;
      pullingSkills = true;
      Promise.resolve()
        .then(() => pullSkillsImpl(env, { fetch: fetchImpl, etag: skillsEtag }))
        .then(result => {
          lastSkillsError = '';
          if (result && result.etag !== undefined) skillsEtag = result.etag;
          if (!result || result.notModified || result.skippedReason) return;
          // A skill kept for its local edits is reported on every pull that changes something;
          // repeating it each minute on its own would drown the log.
          const kept = (result.kept || []).join(',');
          if (result.written.length || result.removed.length || kept !== lastSkillsKept) {
            console.log('[agent] Skills: ' + skills.summary(result) + '.');
          }
          lastSkillsKept = kept;
        })
        .catch(error => {
          // Once per distinct failure: a hub that is down for an hour is one line, not sixty.
          if (error.message !== lastSkillsError) console.log('[agent] Skills: pull failed (' + error.message + ')');
          lastSkillsError = error.message;
        })
        .finally(() => { pullingSkills = false; });
    }, skillsSyncMs);
  }

  // Of its own and not with the uploads above, which can take long.
  if (workReport) setIntervalImpl(() => workReport.check(), WORK_REPORT_MS / 6);

  const httpServer = http.createServer((request, response) => {
    Promise.resolve(handleHttpRequest(request, response)).catch(() => {
      if (!response.headersSent) fileError(response, 500, 'file_io_failed');
      else response.destroy();
    });
  });
  const webSocketServer = new WebSocketServer({ server: httpServer, handleProtocols: () => 'tty' });
  webSocketServer.on('connection', (socket, request) => {
    const requestPath = (request && request.url ? request.url : '/').split('?')[0];
    if (requestPath === '/shell') handleShell(socket);
    else handleAgent(socket);
  });

  httpServer.on?.('close', () => {
    signInPrivacy.dispose();
    if (scrollbackDirectory) try { fs.rmSync(scrollbackDirectory, { recursive: true, force: true }); } catch {}
  });
  httpServer.listen(port);
  console.log('[agent] Agent server listening on :' + port +
    ' (paths: /, /shell, /agenthub/files/:id, /agenthub/credentials, /agenthub/git-credentials, /agenthub/messages, /agenthub/transcript, /agenthub/commands, /agenthub/models, /agenthub/attachments' +
    (modToken ? ', /agenthub/mod/*' : '') + ')');
  postStatus('Running');
  if (callback && token && modelCatalog.supported() && env.AGENTHUB_MODEL_DISCOVERY !== '0') {
    const modelDelay = Number.parseInt(env.AGENTHUB_MODEL_DISCOVERY_DELAY_MS || '', 10);
    const modelTimer = setTimeoutImpl(pushModelCatalog, Number.isSafeInteger(modelDelay) && modelDelay >= 0 ? modelDelay : 45_000);
    if (modelTimer && typeof modelTimer.unref === 'function') modelTimer.unref();
  }

  for (const signal of ['SIGTERM', 'SIGINT']) {
    processLike.on(signal, () => {
      shuttingDown = true;
      closeTerminalWaits();
      beforeExit(() => {
        try { term.kill(); } catch {}
        processLike.exit(0);
      });
    });
  }

  return { env, httpServer, webSocketServer };
}

function startFromEnvironment(options = {}) {
  const env = options.env || process.env;
  const driver = loadDriver(env.AGENTHUB_DRIVER);
  return createCommonServer({ env, driver, dependencies: options.dependencies });
}

if (require.main === module) startFromEnvironment();

module.exports = { createCommonServer, startFromEnvironment, exitReason, MAX_BUFFER };
