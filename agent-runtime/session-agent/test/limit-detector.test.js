'use strict';

// The usage-limit detector (common/limit-detector.js) and each driver's patterns, fed the
// sentences the pinned CLIs print (docs/account-limits.md has the table and where each string
// was read). The Claude sentences are the fallback for a session without the mod.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createLimitDetector, matchLimit, stripAnsi, toIso } = require('../../common/limit-detector');
const { validateDriver } = require('../../common/driver-contract');
const claude = require('../../claude/driver');
const codex = require('../../codex/driver');
const cursor = require('../../cursor/driver');
const openclaw = require('../../openclaw/driver');
const opencode = require('../../opencode/driver');

const NOW = Date.UTC(2026, 9, 11, 12, 0, 0);
const now = () => NOW;

function detector(patterns) {
  const hits = [];
  const instance = createLimitDetector({ patterns, now, onHit: hit => hits.push(hit) });
  return { instance, hits };
}

test('strips the control sequences a TUI wraps its text in', () => {
  assert.equal(stripAnsi('\x1b[31mYou\'ve hit\x1b[0m your limit\x1b[2K\x1b]0;title\x07 now'), 'You\'ve hit your limit now');
});

test('every driver passes the contract with its patterns, and the contract rejects malformed ones', () => {
  for (const driver of [claude, codex, cursor, openclaw, opencode]) {
    assert.doesNotThrow(() => validateDriver(driver), driver.name);
    assert.ok(driver.limitPatterns.length > 0, driver.name);
  }
  const valid = { ...cursor };
  assert.throws(() => validateDriver({ ...valid, limitPatterns: 'x' }), /limitPatterns must be an array/);
  assert.throws(() => validateDriver({ ...valid, limitPatterns: [{ pattern: 'not a regexp' }] }), /limitPatterns entries/);
  assert.throws(() => validateDriver({ ...valid, limitPatterns: [{ pattern: /x/, resetsAt: 'no' }] }), /limitPatterns entries/);
});

test('fires once per start, from the first feed that sees the notice, across chunk boundaries', () => {
  const { instance, hits } = detector(codex.limitPatterns);

  instance.feedTerminal('\x1b[1mYou\'ve hit your ');
  assert.deepEqual(hits, []);
  instance.feedTerminal('usage limit. Try again at 3:15 PM.\r\n');
  instance.feedTerminal('You\'ve hit your usage limit.\r\n');
  instance.feedStderr('Usage limit reached');
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0], { detail: 'You\'ve hit your usage limit. Try again at 3:15 PM.', resetsAt: null });
  assert.equal(instance.fired, true);

  instance.reset();
  assert.equal(instance.fired, false);
  instance.feedTerminal('Usage limit reached\n');
  assert.equal(hits.length, 2);
});

test('Codex: the TUI sentences and the exec --json codes, with the reset read from the JSON body', () => {
  const { instance, hits } = detector(codex.limitPatterns);
  // String table of @openai/codex 0.160.0: "You've hit your usage limit." and the usage_limit_reached code.
  instance.feedTerminal('{"type":"error","message":"usage_limit_reached: You\'ve hit your usage limit.","resets_at":1791000000,"plan_type":"plus"}\n');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].resetsAt, new Date(1791000000 * 1000).toISOString());

  const seconds = detector(codex.limitPatterns);
  seconds.instance.feedTerminal('{"error":{"code":"rate_limit_reached","reset_after_seconds":900}}\n');
  assert.equal(seconds.hits[0].resetsAt, new Date(NOW + 900_000).toISOString());

  for (const line of [
    'Usage limit reached. You\'ve reached your usage limit. Increase your limits to continue using codex.',
    'workspace_member_usage_limit_reached',
    'quota_exceeded'
  ]) {
    const one = detector(codex.limitPatterns);
    one.instance.feedTerminal(line + '\n');
    assert.equal(one.hits.length, 1, line);
    assert.equal(one.hits[0].resetsAt, null, line);
  }
});

test('OpenClaw: the notices openclaw 2026.7.1-2 prints for its upstream at a limit', () => {
  for (const line of [
    'Your Codex usage limit is reached.',
    'weekly Codex usage limit is reached',
    'Anthropic returned a billing error — check your account for subscription or usage limits, then try again.',
    'API rate limit reached. Please try again later.',
    'The model provider returned HTTP 429 before replying. This can mean rate limiting, exhausted quota, or an account balance problem.'
  ]) {
    const { instance, hits } = detector(openclaw.limitPatterns);
    instance.feedTerminal(line + '\n');
    assert.equal(hits.length, 1, line);
    assert.equal(hits[0].detail, line);
  }
});

test('Claude fallback: the CLI sentences, an ISO reset only when one is in the line', () => {
  for (const line of ['You\'ve hit your limit', 'You\'ve hit your usage limit', 'You\'ve hit your weekly limit · resets at 3pm',
    // As 2.1.358 prints them with -p, alone on their line (#1104).
    'You\'ve hit your 5-hour limit · resets 3:13pm (UTC)', 'You\'ve hit your Opus limit · resets 3:13pm (UTC)',
    'Usage limit reached · resets in 2h', 'You\'re out of extra usage']) {
    const { instance, hits } = detector(claude.limitPatterns);
    instance.feedTerminal('\x1b[33m' + line + '\x1b[0m\r\n');
    assert.equal(hits.length, 1, line);
    assert.equal(hits[0].resetsAt, null, line);
  }
  // Limits of other things, which an agent can print as well.
  for (const line of ['You\'ve hit your file-size limit', 'You\'ve hit your per-user limit']) {
    const { instance, hits } = detector(claude.limitPatterns);
    instance.feedTerminal(line + '\r\n');
    assert.equal(hits.length, 0, line);
  }
  const iso = detector(claude.limitPatterns);
  iso.instance.feedTerminal('Usage limit reached · resets at 2026-10-11T15:00:00Z\n');
  assert.equal(iso.hits[0].resetsAt, '2026-10-11T15:00:00.000Z');
});

test('OpenCode: its own notices, the Go reset duration read relative to now', () => {
  // The Go retry status as 1.18.35 composed it from a 429 GoUsageLimitError with retry-after 8100.
  const go = '5 hour usage limit reached. It will reset in 2 hours 15 minutes. To continue using this model now, ' +
    'enable usage from your available balance - https://opencode.ai/workspace/wrk_test/go';
  const reset = new Date(NOW + 8100 * 1000).toISOString();
  const printed = detector(opencode.limitPatterns);
  printed.instance.feedTerminal('\n[agenthub] ' + go + '\n');
  assert.equal(printed.hits.length, 1);
  assert.equal(printed.hits[0].resetsAt, reset);

  // The TUI's status line: the first 80 characters, then its retry counter.
  const tui = detector(opencode.limitPatterns);
  tui.instance.feedTerminal('\x1b[38;2;224;108;117m' + go.slice(0, 80) + '… (click to expand) [retrying in 2h 14m attempt #1]\x1b[0m');
  assert.equal(tui.hits[0].resetsAt, reset);

  for (const [duration, seconds] of [['1 day 3 hours', 97200], ['1 day', 86400], ['45 minutes', 2700], ['less than a minute', 60]]) {
    const { instance, hits } = detector(opencode.limitPatterns);
    instance.feedTerminal('Usage limit reached. It will reset in ' + duration + '. To continue using this model now\n');
    assert.equal(hits[0].resetsAt, new Date(NOW + seconds * 1000).toISOString(), duration);
  }
  // Without retry-after OpenCode leaves the duration empty; the hub's default applies.
  const empty = detector(opencode.limitPatterns);
  empty.instance.feedTerminal('Usage limit reached. It will reset in . To continue using this model now\n');
  assert.equal(empty.hits[0].resetsAt, null);

  for (const line of ['Free usage exceeded, subscribe to Go', 'Error: Quota exceeded. Check your plan and billing details.']) {
    const { instance, hits } = detector(opencode.limitPatterns);
    instance.feedTerminal(line + '\n');
    assert.equal(hits.length, 1, line);
    assert.equal(hits[0].resetsAt, null, line);
  }
  // A provider's own wording passed through is not an OpenCode sentence.
  const other = detector(opencode.limitPatterns);
  other.instance.feedTerminal('Error: Rate limit exceeded\nToo Many Requests\n');
  assert.deepEqual(other.hits, []);
});

test('Cursor: conservative sentences only, never a bare "rate limit"', () => {
  const { instance, hits } = detector(cursor.limitPatterns);
  instance.feedTerminal('GitHub API rate limit exceeded (5,000/hr shared across all tools and agents)\n');
  instance.feedTerminal('Warning: rate limited — try again in a moment\n');
  assert.deepEqual(hits, []);
  instance.feedTerminal('You\'ve hit your usage limit\n');
  assert.equal(hits.length, 1);
});

test('a chat pipe: result and error events are searched, assistant text is not', () => {
  const { instance, hits } = detector(claude.limitPatterns);
  instance.feedChatLine('{"type":"assistant","message":{"content":[{"type":"text","text":"The docs say: You\'ve hit your usage limit"}]}}');
  instance.feedChatLine('not json');
  instance.feedChatLine('{"type":"result","subtype":"success","is_error":false,"result":"done"}');
  assert.deepEqual(hits, []);
  instance.feedChatLine('{"type":"result","subtype":"error_during_execution","is_error":true,"result":"You\'ve hit your usage limit · resets at 2026-10-11T15:00:00Z"}');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].resetsAt, '2026-10-11T15:00:00.000Z');
  assert.match(hits[0].detail, /^You've hit your usage limit/);
});

test('reset times are normalised: unix seconds, milliseconds, ISO, junk', () => {
  assert.equal(toIso(1791000000), new Date(1791000000 * 1000).toISOString());
  assert.equal(toIso(1791000000000), new Date(1791000000000).toISOString());
  assert.equal(toIso('2026-10-11T15:00:00Z'), '2026-10-11T15:00:00.000Z');
  assert.equal(toIso('3:15 PM'), null);
  assert.equal(toIso(42), null);
  assert.equal(toIso(null), null);
  assert.equal(toIso({}), null);
});

test('a driver without patterns is a detector that never fires', () => {
  const { instance, hits } = detector(undefined);
  assert.equal(instance.armed, false);
  instance.feedTerminal('You\'ve hit your usage limit\n');
  assert.deepEqual(hits, []);
  assert.equal(matchLimit([], 'You\'ve hit your usage limit'), null);
});
