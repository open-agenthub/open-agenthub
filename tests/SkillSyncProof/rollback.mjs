import assert from 'node:assert/strict';

const name = 'upgrade-' + Date.now();
async function call(port, tool, args) {
  const response = await fetch(`http://127.0.0.1:${port}/internal/sessions/s1/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Token': 'proof-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: tool, arguments: { name, ...args } } })
  });
  assert.equal(response.status, 200);
  return (await response.json()).result.content[0].text;
}

for (const v of [1, 2, 3]) {
  const saved = await call(18177, 'upload_skill', { content: '# body ' + v,
    files: [{ path: 'helper', content: 'helper ' + v }] });
  assert.ok(saved.includes('as v' + v));
}
for (const version of [undefined, 2, 1]) {
  const body = await call(18176, 'get_skill', { version });
  assert.ok(body.trim().endsWith('# body ' + (version ?? 3)), body);
  const helper = await call(18176, 'get_skill', { version, file: 'helper' });
  assert.ok(helper.trim().endsWith('helper ' + (version ?? 3)), helper);
}
console.log('Previous hub read the latest and both older instructions and helpers');
