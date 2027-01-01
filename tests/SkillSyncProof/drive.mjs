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
  function batch(calls) {
    const input = calls.map(([tool, args], index) => JSON.stringify({
      jsonrpc: '2.0', id: index + 1, method: 'tools/call',
      params: { name: tool, arguments: { name, ...args } }
    })).join('\n') + '\n';
    return run('skills/server.mjs', input).trim().split('\n').map(line => JSON.parse(line).result);
  }
  return { HOME, dir, call, batch, sync: () => run('common/skills-sync-up.js'),
    pull: () => run('common/skills.js', '', ['--pull']), clean: () => fs.rmSync(HOME, { recursive: true }) };
}
const a = runtime('s1', 'proof-token', process.env.RUNTIME_A);
const b = runtime('s2', 'other-token');
try {
  if (process.env.COPY_CASE) checkCopy(process.env.COPY_CASE);
  else checkSync();
} finally {
  a.clean();
  b.clean();
}

function checkCopy(mode) {
  if (mode === 'refresh') {
    const out = path.join(a.HOME, 'edits');
    const clean = path.join(a.HOME, 'clean');
    assert.match(b.call('upload_skill', { content: '# initial', files: [{ path: 'old.js', content: 'one' }] }), /as v1/);
    for (const out_dir of [out, clean]) a.call('get_skill', { out_dir });
    fs.appendFileSync(path.join(out, 'SKILL.md'), ' edited');
    assert.match(b.call('upload_skill', { base_version: 1, content: '# current', files: [{ path: 'new.js', content: 'two' }] }), /as v2/);
    assert.match(a.call('get_skill', { out_dir: out }), /another directory/);
    assert.equal(fs.readFileSync(path.join(out, 'SKILL.md'), 'utf8'), '# initial edited');
    a.call('get_skill', { out_dir: clean });
    assert.deepEqual(fs.readdirSync(clean).sort(), ['SKILL.md', 'new.js']);
    fs.writeFileSync(path.join(clean, 'mine'), 'keep');
    assert.match(a.call('get_skill', { out_dir: clean }), /another directory/);
    assert.equal(fs.readFileSync(path.join(clean, 'mine'), 'utf8'), 'keep');
    console.log('External refresh replaced only the untouched bundle');
  } else if (mode === 'external') {
    const out = path.join(a.HOME, 'edits');
    assert.match(b.call('upload_skill', { content: '# initial', files: [{ path: 'old.js', content: 'one' }] }), /as v1/);
    a.call('get_skill', { out_dir: out });
    fs.appendFileSync(path.join(out, 'SKILL.md'), ' edited');
    assert.match(b.call('upload_skill', { base_version: 1, content: '# current', files: [{ path: 'new.js', content: 'two' }] }), /as v2/);
    a.pull();
    assert.match(a.call('upload_skill', { path: out }), /now v2.*compare/);
    assert.match(b.call('get_skill'), /new.js/);
    assert.equal(fs.readFileSync(path.join(out, 'SKILL.md'), 'utf8'), '# initial edited');
    console.log('External edit kept v1 across proxy restart and a managed pull of v2');
    const unknown = path.join(a.HOME, 'unknown');
    fs.cpSync(out, unknown, { recursive: true });
    assert.match(a.call('upload_skill', { path: unknown }), /v2.*get_skill.*base_version.*replace/);
    assert.match(a.call('upload_skill', { content: '# inline' }), /v2.*get_skill.*base_version.*replace/);
    assert.match(a.call('upload_skill', { path: unknown, base_version: 2 }), /as v3/);
  } else if (mode === 'helper') {
    const helper = path.join(a.dir, 'scripts', 'old.js');
    assert.match(b.call('upload_skill', { content: '# one', files: [{ path: 'scripts/old.js', content: 'first' }] }), /as v1/);
    a.pull();
    fs.writeFileSync(helper, 'edited');
    assert.match(b.call('upload_skill', { base_version: 1, content: '# two', files: [{ path: 'new.js', content: 'second' }] }), /as v2/);
    const [read, upload] = a.batch([
      ['get_skill', { out_dir: path.join(a.HOME, 'compare') }],
      ['upload_skill', { path: helper, content: '# one' }]
    ]);
    assert.match(read.content[0].text, /new.js/);
    assert.match(upload.content[0].text, /now v2.*compare/);
    assert.doesNotMatch(upload.content[0].text, /base_version/);
    assert.match(b.call('get_skill'), /new.js/);
    assert.match(a.call('get_skill', { out_dir: a.dir }), /discard your edit.*next sync/);
    fs.rmSync(a.dir, { recursive: true });
    a.pull();
    assert.equal(fs.readFileSync(path.join(a.dir, 'SKILL.md'), 'utf8'), '# two');
    assert.deepEqual(fs.readdirSync(a.dir).sort(), ['SKILL.md', 'new.js']);
    console.log('Nested helper retained v1 after comparison with v2 in the same proxy');
  } else if (mode === 'local') {
    const file = path.join(a.dir, 'SKILL.md');
    fs.mkdirSync(a.dir, { recursive: true });
    fs.writeFileSync(file, '# original');
    assert.match(a.sync(), /created: 1/);
    assert.match(b.call('upload_skill', { base_version: 1, content: '# current' }), /as v2/);
    a.pull();
    a.sync();
    assert.equal(fs.readFileSync(file, 'utf8'), '# current');
    fs.writeFileSync(file, '# new edit');
    assert.match(a.sync(), /updated: 1/);
    assert.match(b.call('get_skill'), /# new edit/);
    console.log('Untouched session folder refreshed to v2 and auto-saved the next edit');
  } else throw new Error('Unknown COPY_CASE');
}

function checkSync() {
  const save = i => assert.match(b.call('upload_skill', { base_version: i - 1, content: '# version ' + i,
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
    function forgetCopy() {
      // Simulate loss only for this copy so unrelated fixtures stay managed.
      const known = JSON.parse(fs.readFileSync(manifest));
      known.skills = known.skills.filter(item => item !== name);
      delete known.bases[name];
      delete known.hashes[name];
      fs.writeFileSync(manifest, JSON.stringify(known));
    }
    forgetCopy();
    assert.match(a.sync(), /skipped: 1/);
    assert.match(fs.readFileSync(body, 'utf8'), /local edit/);
    assert.match(b.call('get_skill'), /\(v3,/);
    fs.writeFileSync(body, '# version 1');
    forgetCopy();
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
    assert.match(b.call('upload_skill', { name: created, base_version: 3, content: '# changed elsewhere' }), /as v4/);
    fs.writeFileSync(file, '# unsaved edit');
    assert.match(a.sync(), /skipped: 1/);
    assert.equal(fs.readFileSync(file, 'utf8'), '# unsaved edit');
    assert.match(b.call('get_skill', { name: created }), /# changed elsewhere/);
    assert.match(a.call('upload_skill', { name: created, path: localDir }), /now v4.*compare/);
    console.log('Session-created folder kept its base through an undo, saved the next edit and retained a conflict');
  }
}
