import assert from 'node:assert/strict';

const name = 'race-' + Date.now();
async function request(id, route, body) {
  const port = id === 's2' ? process.env.SECOND_PORT || 18176 : 18176;
  const result = await fetch(`http://127.0.0.1:${port}/internal/sessions/` + id + route, {
    signal: AbortSignal.timeout(10000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': id === 's1' ? 'proof-token' : 'other-token' },
    body: JSON.stringify(body)
  });
  assert.equal(result.status, 200);
  return result.json();
}
function save(id, content, baseVersion) {
  return request(id, '/skills/import', { skills: [{ name, content, baseVersion,
    files: [{ path: 'helper', content }] }] });
}
assert.deepEqual((await save('s1', 'original')).created, [name]);
const writers = ['s1', 's2'];
const replies = await Promise.all(writers.map(id => save(id, id, 1)));
assert.equal(replies.filter(r => r.updated.length).length, 1);
assert.equal(replies.filter(r => r.conflicts[name]?.includes('v2')).length, 1);
const winner = writers[replies.findIndex(r => r.updated.length)];
for (const file of [undefined, 'helper']) {
  const { result } = await request('s1', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_skill', arguments: { name, file } } });
  assert.ok(result.content[0].text.trim().endsWith(winner));
}
console.log('One v2, one conflict, winning body and helper agree');
