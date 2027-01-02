'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const runtime = path.join(__dirname, '..', '..');
const plugin = 'agenthub-session-context';

test('the prompt hook is additive and reads the current session environment', async t => {
  const { default: register } = await import('../../openclaw/session-context/index.mjs');
  let build;
  register({ on(name, handler) {
    assert.equal(name, 'before_prompt_build');
    build = handler;
  } });
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env = { AGENTHUB_OPENCLAW_SYSTEM_CONTEXT: JSON.stringify('Owner instructions.\nSecond line.') };
  assert.deepEqual(build(), { appendSystemContext: 'Owner instructions.\nSecond line.' });
  process.env.AGENTHUB_OPENCLAW_SYSTEM_CONTEXT = JSON.stringify('');
  assert.equal(build(), undefined);
});

test('startup preserves other plugins and removes legacy managed prompt content', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-openclaw-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'openclaw.json');
  const legacy = path.join(dir, 'APPEND_SYSTEM.md');
  const project = path.join(dir, 'SYSTEM.md');
  fs.writeFileSync(configPath, JSON.stringify({ plugins: {
    allow: ['existing'], deny: ['disabled', plugin], load: { paths: ['/existing'] },
    entries: { existing: { enabled: true }, [plugin]: { enabled: false } }
  } }));
  fs.writeFileSync(legacy, 'stale');
  fs.writeFileSync(project, 'project prompt');

  for (let start = 0; start < 2; start++) {
    const output = execFileSync(process.execPath,
      [path.join(runtime, 'openclaw/session-prompt.mjs'), configPath, dir], {
        env: { RUNTIME: runtime, AGENTHUB_SYSTEM_PROMPT: 'Owner rule.' },
        encoding: 'utf8'
      });
    assert.match(JSON.parse(output), /^Owner rule\.\n\nOnly commands on the list of this session run here\./);
    const free = execFileSync(process.execPath, [path.join(runtime, 'openclaw/session-prompt.mjs'), configPath, dir], { env: { RUNTIME: runtime, AGENTHUB_SYSTEM_PROMPT: 'Owner rule.', AGENTHUB_AUTO_APPROVE: '1' }, encoding: 'utf8' });
    assert.equal(JSON.parse(free), 'Owner rule.');
  }

  const { plugins } = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(plugins.load.paths, [path.join(runtime, 'openclaw/session-context/index.mjs'), '/existing']);
  assert.deepEqual(plugins.allow, ['existing', plugin]);
  assert.deepEqual(plugins.deny, ['disabled']);
  assert.deepEqual(plugins.entries.existing, { enabled: true });
  assert.deepEqual(plugins.entries[plugin], { enabled: true, hooks: { allowPromptInjection: true } });
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(project, 'utf8'), 'project prompt');
});
