import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const name = 'proof-' + Date.now();
function runtime(id, token, root = 'agent-runtime') {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-proof-'));
  const env = { ...process.env, HOME, AGENTHUB_CALLBACK_TOKEN: token,
    AGENTHUB_CALLBACK_URL: 'http://127.0.0.1:18176/internal/sessions/' + id };
  const dir = HOME + '/.claude/skills/' + name;
  function run(file, input, args = []) {
    return execFileSync(process.execPath, [root + '/' + file, ...args], { env, input, encoding: 'utf8', timeout: 15000 });
  }
  function call(tool, args = {}) {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: tool, arguments: { name, ...args } } };
    const response = JSON.parse(run('skills/server.mjs', JSON.stringify(message) + '\n'));
    return response.result?.content[0].text ?? JSON.stringify(response);
  }
  return { dir, call, sync: () => run('common/skills-sync-up.js'),
    pull: () => run('common/skills.js', '', ['--pull']), clean: () => fs.rmSync(HOME, { recursive: true }) };
}
const a = runtime('s1', 'proof-token', process.env.RUNTIME_A);
const b = runtime('s2', 'other-token');
try {
  const save = i => assert.match(b.call('upload_skill', { content: '# version ' + i,
    files: [{ path: 'script-' + i, content: 'run' }] }), new RegExp('as v' + i));
  save(1);
  a.call('get_skill', { out_dir: a.dir });
  assert.equal(fs.readFileSync(a.dir + '/script-1', 'utf8'), 'run');
  save(2);
  save(3);
  console.log(a.sync());
  assert.match(b.call('get_skill'), /\(v3,/);
  console.log('v3 retained');
  if (process.env.OLD_HUB) {
    assert.match(a.call('upload_skill', { content: '# compatible', base_version: 3 }), /as v4/);
    console.log('Older hub accepted optional arguments');
  } else if (!process.env.RUNTIME_A) {
    const body = a.dir + '/SKILL.md';
    const manifest = path.join(path.dirname(a.dir), '.agenthub-managed.json');
    assert.match(a.call('upload_skill', { path: a.dir }), /now v3.*compare/);
    fs.appendFileSync(body, ' local edit');
    a.pull();
    assert.match(fs.readFileSync(body, 'utf8'), /local edit/);
    assert.match(a.call('upload_skill', { content: 'edited' }), /now v3.*compare/);
    fs.rmSync(manifest);
    assert.match(a.sync(), /skipped: 1/);
    assert.match(fs.readFileSync(body, 'utf8'), /local edit/);
    assert.match(b.call('get_skill'), /\(v3,/);
    fs.writeFileSync(body, '# version 1');
    fs.rmSync(manifest);
    assert.match(a.sync(), /updated: 0, unchanged: [1-9]/);
    assert.equal(fs.readFileSync(body, 'utf8'), '# version 3');
    assert.deepEqual(fs.readdirSync(a.dir).sort(), ['SKILL.md', 'script-3']);
    assert.match(a.call('get_skill', { version: 1, out_dir: a.dir }), /script-1/);
    assert.match(a.call('upload_skill', { path: a.dir, replace: true }), /as v4/);
    assert.match(b.call('restore_skill_version', { version: 3 }), /new v5/);
    console.log('Conflicts, restart recovery, renamed files and deliberate rollback passed');

    const created = name + '-local';
    const localDir = path.join(path.dirname(a.dir), created);
    fs.mkdirSync(localDir);
    const file = path.join(localDir, 'SKILL.md');
    fs.writeFileSync(file, '# created here');
    assert.match(a.sync(), /created: 1/);
    // A previous process may have exited after the hub committed but before
    // it could write the acknowledgement. Replaying must preserve auto-sync.
    const state = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    delete state.bases[created];
    fs.writeFileSync(manifest, JSON.stringify(state));
    assert.match(a.sync(), /unchanged: 1/);
    assert.ok(!JSON.parse(fs.readFileSync(manifest, 'utf8')).skills.includes(created));
    fs.writeFileSync(file, '# updated here');
    assert.match(a.sync(), /updated: 1/);
    fs.writeFileSync(file, '# created here');
    assert.match(a.sync(), /unchanged: 1/);
    const held = JSON.parse(fs.readFileSync(manifest, 'utf8')).bases[created];
    assert.equal(held.version, 2);
    assert.equal(held.earlierVersion, 1);
    assert.match(a.sync(), /No local skills|updated: 0/);
    fs.writeFileSync(file, '# third edit');
    assert.match(a.sync(), /updated: 1/);
    assert.match(b.call('get_skill', { name: created }), /# third edit/);
    assert.match(b.call('upload_skill', { name: created, content: '# changed elsewhere' }), /as v4/);
    fs.writeFileSync(file, '# unsaved edit');
    assert.match(a.sync(), /skipped: 1/);
    assert.equal(fs.readFileSync(file, 'utf8'), '# unsaved edit');
    assert.match(b.call('get_skill', { name: created }), /# changed elsewhere/);
    assert.match(a.call('upload_skill', { name: created, path: localDir }), /now v4.*compare/);
    console.log('Session-created folder kept its base through an undo, saved the next edit and retained a conflict');
  }
} finally {
  a.clean();
  b.clean();
}
