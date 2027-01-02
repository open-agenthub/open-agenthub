import assert from 'node:assert/strict';
import WebSocket from '../../frontend/node_modules/ws/wrapper.mjs';
import { viewerToken } from '../../browser-runtime/supervisor.mjs';

const valid = { 'X-Browser-Viewer': viewerToken('fixture') };
const cases = [
  ['empty', {}],
  ['different', { 'X-Browser-Viewer': viewerToken('other-fixture') }],
  ['viewer', valid],
  ['origin', { ...valid, Origin: 'https://example.com' }],
];

function upgrade(port, headers) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/', 'binary', { headers, handshakeTimeout: 5000 });
    socket.once('unexpected-response', (_, response) => {
      response.destroy();
      resolve(response.statusCode);
    });
    socket.once('message', data => {
      socket.terminate();
      resolve(data.toString().trim());
    });
    socket.once('error', reject);
  });
}

for (const [name, headers] of cases) {
  const accepted = name === 'viewer';
  for (const port of [6080, 6082]) {
    const http = await fetch('http://127.0.0.1:' + port + '/', { headers });
    await http.body.cancel();
    const result = await upgrade(port, headers);
    console.log(port, name, http.status, result);
    assert.ok(http.status >= 400);
    assert.equal(result, accepted ? 'RFB 003.008' : 403);
  }
  const health = await fetch('http://127.0.0.1:6081/healthz', { headers });
  const dialog = await fetch('http://127.0.0.1:6081/dialog', {
    headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST', body: '{}',
  });
  const result = await upgrade(6081, headers);
  console.log(6081, name, dialog.status, result, 'health', health.status);
  assert.equal(health.status, name === 'origin' ? 403 : 200);
  assert.equal(dialog.status, accepted ? 200 : 403);
  assert.equal(result, accepted ? 404 : 403);
}
