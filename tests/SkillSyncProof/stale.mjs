import assert from 'node:assert/strict';

const name = 'stale-' + Date.now();
async function save(session, content, origin = {}) {
  const reply = await fetch('http://127.0.0.1:18176/internal/sessions/' + session + '/skills/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': session === 's1' ? 'proof-token' : 'other-token' },
    body: JSON.stringify({ skills: [{ name, content, files: [{ path: 'helper', content: 'run' }], ...origin }] })
  });
  assert.equal(reply.status, 200);
  return reply.json();
}

const baseId = (await save('s2', '# one', { baseVersion: 0 })).bases[0].id;
for (const [baseVersion, content] of [[1, '# two'], [2, '# three']])
  assert.deepEqual((await save('s2', content, { baseId, baseVersion })).updated, [name]);
for (const origin of [{ baseId, baseVersion: 1 }, { baseVersion: 0 }, {}]) {
  const unedited = await save('s1', '# one', origin);
  assert.deepEqual(unedited.unchanged, [name]);
  if (origin.baseVersion !== undefined) {
    const edited = await save('s1', '# local', origin);
    assert.match(edited.conflicts[name], /now v3.*compare/);
  }
  const probe = await save('s2', '# probe', { baseId, baseVersion: 1 });
  assert.match(probe.conflicts[name], /now v3/);
}
// A legacy runtime cannot distinguish a new edit from a changed stale copy.
assert.equal((await save('s1', '# legacy edit')).bases[0].version, 4);
console.log('Stale, unknown and legacy history matches retained v3, legacy new text became v4');
