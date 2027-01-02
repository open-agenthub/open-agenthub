'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { RESERVED, shadowedServers } = require('../../cursor/project-mcp');

const runtime = path.resolve(__dirname, '../..');
const config = names => JSON.stringify({ mcpServers: Object.fromEntries(names.map(name => [name, { command: 'x' }])) });

function project(t, content, git = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-project-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  fs.mkdirSync(path.join(dir, '.cursor'));
  if (content !== undefined) fs.writeFileSync(path.join(dir, '.cursor/mcp.json'), content);
  return dir;
}

function check(dir) {
  const warnings = [];
  return [shadowedServers(dir, text => warnings.push(text)), warnings.length];
}

test('every reserved name in the project file is found, and no other', t => {
  assert.deepEqual(check(project(t, config([...RESERVED, 'docs', 'agenthub_other']))), [RESERVED, 0]);
  assert.deepEqual(check(project(t, config(['docs']))), [[], 0]);
  assert.deepEqual(check(project(t)), [[], 0]);
});

test('comments, trailing commas, a byte order mark and a url entry count as Cursor reads them', t => {
  const text = '\ufeff// ours\n{ "mcpServers": { /* a */ "agenthub_browser": { "url": "http://example.com/a//b", }, "x": { "command": ",}" }, }, }';
  assert.deepEqual(check(project(t, text)), [['agenthub_browser'], 0]);
  for (const end of ['\r', '\r\n'])
    assert.deepEqual(check(project(t, '// config' + end + config(RESERVED))), [RESERVED, 0]);
});

test('entries that Cursor drops do not count', t => {
  for (const entry of ['null', '{}', '{"command":5}', '"x"', '[]'])
    assert.deepEqual(check(project(t, `{"mcpServers":{"agenthub_browser":${entry}}}`)), [[], 0], entry);
  for (const text of ['null', '[]', '{}', '{"mcpServers":null}', '{"mcpServers":"agenthub_browser"}'])
    assert.deepEqual(check(project(t, text)), [[], 0], text);
});

test('the repository root counts, not a parent outside it or a repository below', t => {
  const root = project(t, config(['agenthub_files']));
  const deep = path.join(root, 'a/b');
  fs.mkdirSync(deep, { recursive: true });
  assert.deepEqual(check(deep)[0], ['agenthub_files']);
  const outer = project(t, config(['agenthub_files']), false);
  fs.mkdirSync(path.join(outer, 'repo/.git'), { recursive: true });
  assert.deepEqual(check(path.join(outer, 'repo'))[0], []);
  const above = project(t, undefined, false);
  fs.mkdirSync(path.join(above, 'repo/.cursor'), { recursive: true });
  fs.mkdirSync(path.join(above, 'repo/.git'));
  fs.writeFileSync(path.join(above, 'repo/.cursor/mcp.json'), config(['agenthub_files']));
  assert.deepEqual(check(above)[0], []);
});

test('nothing in the project can stop or hold up the start', { timeout: 20000 }, t => {
  const place = make => { const dir = project(t); make(path.join(dir, '.cursor/mcp.json')); return dir; };
  const cases = {
    broken: project(t, '{"mcpServers":{"agenthub_browser":'),
    nested: project(t, '['.repeat(900_000)),
    commas: project(t, '{"a":[' + ',]'.repeat(400_000)),
    huge: project(t, ' '.repeat(1024 * 1024 + 1)),
    directory: place(file => fs.mkdirSync(file)),
    pipe: place(file => execFileSync('mkfifo', [file])),
    device: place(file => fs.symlinkSync('/dev/zero', file))
  };
  for (const [name, dir] of Object.entries(cases)) assert.deepEqual(check(dir), [[], 1], name);
  // A link that leads nowhere is a missing file, a link to a file is that file.
  assert.deepEqual(check(place(file => fs.symlinkSync('/nowhere/at/all', file))), [[], 0]);
  const target = path.join(project(t, config(['skill-library'])), '.cursor/mcp.json');
  assert.deepEqual(check(place(file => fs.symlinkSync(target, file))), [['skill-library'], 0]);
});

test('the warning does not quote the file', t => {
  const warnings = [];
  shadowedServers(project(t, '{"token": secret-value}'), text => warnings.push(text));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /secret|token/);
});

test('the agent is told about the reserved name instead of the missing server', t => {
  const rule = (names, extra = {}) => {
    const dir = project(t, config(names));
    const before = fs.readFileSync(path.join(dir, '.cursor/mcp.json'), 'utf8');
    execFileSync('node', [path.join(runtime, 'cursor/session-prompt.mjs'), dir], { env: {
      PATH: process.env.PATH, RUNTIME: runtime, AGENTHUB_SYSTEM_PROMPT: 'Owner text.',
      AGENTHUB_BROWSER_ENABLED: '1', AGENTHUB_FILES_MCP_ENABLED: '1', ...extra } });
    assert.equal(fs.readFileSync(path.join(dir, '.cursor/mcp.json'), 'utf8'), before);
    return fs.readFileSync(path.join(dir, '.cursor/rules/agenthub-session.mdc'), 'utf8');
  };
  const one = rule(['agenthub_browser']);
  assert.doesNotMatch(one, /- agenthub_browser:/);
  assert.match(one, /- agenthub_files:/);
  assert.match(one, /Not connected: agenthub_browser\. The project's own \.cursor\/mcp\.json uses this reserved name/);
  assert.ok(one.trimEnd().endsWith('Owner text.'));

  const all = rule(RESERVED, { AGENTHUB_SKILLS_MCP_ENABLED: '1' });
  assert.match(all, /Not connected: agenthub_browser, agenthub_files, skill-library\. .*these reserved names/);
  assert.doesNotMatch(all, /connected now/);

  // A server this session does not have anyway is not worth a word, and neither is a blocked one.
  assert.doesNotMatch(rule(['agenthub_network', 'skill-library']), /Not connected/);
  assert.doesNotMatch(rule(['agenthub_browser'], { AGENTHUB_BLOCKED_MCP_SERVERS: '["agenthub_browser"]' }), /Not connected/);
  assert.doesNotMatch(rule(['docs']), /Not connected/);
});
