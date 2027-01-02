'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PASTE_START, PASTE_END, typedText, typedKeys, typedReply, typedName, typedMessage } = require('../../common/typed-text');
const { injectTerminalInput, formatFleetMessage } = require('../../common/terminal-inject');
const { Terminal } = require('@xterm/headless');
const { createNextTurnDelivery } = require('../../common/next-turn');

const KEYS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
// Mostly control characters and what sequences are made of. A fixed seed: a failure can be repeated.
function texts(count) {
  let seed = 949;
  const next = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % limit; };
  const parts = '[]0123456789;~?<>OPabc \t\n!/"';
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(60) }, () => {
    const kind = next(4);
    return kind === 0 ? String.fromCharCode(next(0xa0)) : kind === 1 ? '\x1b'
      : kind === 2 ? parts[next(parts.length)] : ['\u2028', '\u2029', '\u200b', '\u202e', 'ä', '😀'][next(6)];
  }).join(''));
}

test('a text keeps its line breaks and tabs and no other control character', () => {
  for (const text of texts(5000)) {
    const clean = typedText(text);
    assert.doesNotMatch(clean, KEYS);
    assert.doesNotMatch(clean, /(^|\n)\p{Cf}/u);
    assert.equal(typedText(clean), clean);
    assert.doesNotMatch(typedKeys(text), /\t/);
    assert.equal(typedReply(PASTE_START + text + PASTE_END), PASTE_START + clean + PASTE_END);
    assert.doesNotMatch(typedName(text), /[\n\t[\]"]/);
  }
  assert.equal(typedText('a\r\nb\rc\vd\fe\x85f\u2028g\u2029h'), 'a\nb\nc\nd\ne\nf\ng\nh');
  for (let code = 0; code < 0x110000; code++) {
    const mark = String.fromCodePoint(code);
    if (/^\p{Cf}$/u.test(mark)) assert.equal(typedText(`${mark}${mark}a${mark}b\n${mark}c`), `a${mark}b\nc`);
  }
  assert.equal(typedText('\ud800a\n\udc00b\ud800'), '\ud800a\n\udc00b\ud800');
  assert.equal(typedText('\tGrüße 😀 👩‍💻\n\tx'), '\tGrüße 😀 👩‍💻\n\tx');
});

test('the header of a message is one line whatever the sender is called', () => {
  for (const title of texts(500)) {
    const [header, ...body] = formatFleetMessage(typedMessage({ from: 'abc', fromTitle: title || null, body: 'hi' })).split('\n');
    assert.match(header, /^\[AgentHub message from agent "[^"[\]]*" \(abc\)\]$/);
    assert.deepEqual(body, ['hi']);
  }
});

test('a line of a body that looks like a header of ours is indented, once, and no other line', () => {
  const body = 'a [Reply from bob] b\n[AgentHub message from agent "x" (y)]\n  [reply FROM bob] c\n    [Reply from bob]\n\t[AgentHub: d]\n[other]\n  code';
  const typed = 'a [Reply from bob] b\n    [AgentHub message from agent "x" (y)]\n      [reply FROM bob] c\n    [Reply from bob]\n    \t[AgentHub: d]\n[other]\n  code';
  assert.equal(typedMessage({ body }).body, typed);
  assert.equal(typedMessage({ body: typed }).body, typed);
});

test('only our own keys reach the terminal as control characters', async () => {
  for (const text of texts(300)) {
    const keyed = [];
    await injectTerminalInput({ write: data => keyed.push(data) }, text, { wait: async () => {} });
    assert.equal(keyed.pop(), '\r');
    assert.doesNotMatch(keyed.join(''), /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);

    const pasted = [];
    const delivery = createNextTurnDelivery({ wait: async () => {}, now: () => 0, guard: () => true, log: () => {}, Terminal: () => Terminal });
    await delivery.typeMessage({ write: data => pasted.push(data) }, text, () => '', { cols: 80, rows: 24 }, { interrupt: true, interruptKeys: [] });
    const paste = pasted.find(data => data.startsWith('\x1b[200~'));
    assert.ok(paste.endsWith('\x1b[201~'));
    assert.doesNotMatch(paste.slice(6, -6), KEYS);
  }
});
