'use strict';
// #975: a run that meets a sign-in, a code or a captcha ends as failed.
const assert = require('node:assert/strict');
const test = require('node:test');
const { connect } = require('./browser-server');

test('browser_blocked tells the hub one of three words, and the run gets no browser again', async () => {
  let blocked = false;
  await connect('Scheduled', request => {
    if (request.url.endsWith('/blocked')) { blocked = true; return { status: 200, value: { blocked: true, site: 'example.com' } }; }
    return blocked ? { status: 409, value: { code: 'browser_run_blocked', error: 'x' } } : { status: 200, value: {} };
  }, async (client, requests) => {
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'browser_blocked');
    assert.deepEqual(tool.inputSchema.properties.kind.enum, ['sign_in', 'code', 'captcha']);
    assert.match(tool.description, /only when the task itself cannot be done/);
    const free = await client.callTool({ name: 'browser_blocked', arguments: { kind: 'visit https://other.example' } }).catch(error => ({ isError: true, error }));
    assert.equal(free.isError, true);
    assert.equal(requests.length, 0);

    const answer = await client.callTool({ name: 'browser_blocked', arguments: { kind: 'code' } });
    assert.deepEqual(JSON.parse(answer.content[0].text), { blocked: true, site: 'example.com' });
    assert.deepEqual(requests, [{ path: '/internal/sessions/s1/browser/blocked', method: 'POST', body: { kind: 'code' }, run: 'job-1' }]);

    const later = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com' } });
    assert.equal(later.isError, true);
    assert.match(later.content[0].text, /browser_run_blocked.*Finish with what you have done so far/);
  });
});

test('a session with a person has no browser_blocked', () => connect('Interactive', () => ({ status: 200, value: {} }), async client => {
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'browser_stop'));
  assert.ok(!tools.some(tool => tool.name === 'browser_blocked'));
}));
