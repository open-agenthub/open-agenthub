'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reportText } = require('../../common/mcp-entries');

for (const agent of ['codex', 'cursor', 'openclaw']) {
  test(agent + ' keeps working servers and reports only names and fixed reasons', () => {
    const { convertMcp } = require('../../' + agent + '/mcp-config');
    const report = [];
    const config = { mcpServers: {
      good: { command: 'node', args: ['--header', 'A', '--header', 'B'], disabled: false, autoApprove: [] },
      off: { disabled: true, command: 'private-value' },
      old: { type: 'sse', url: 'https://example.com' },
      bad: { url: 'https://example.com', headers: { Authorization: 'Bearer private-value' } },
      agenthub_browser: { command: 'private-value' },
      extra: { command: 'private-value', unknown: 'private-value' }
    } };
    const result = convertMcp(config, ['agenthub_browser'], ...agent === 'cursor' ? [report] : [{}, process.execPath, report]);
    const output = typeof result === 'string' ? result : JSON.stringify(result);
    assert.equal(output.match(/--header/g)?.length, 2);
    assert.doesNotMatch(output + reportText(report) + JSON.stringify(report), /private-value/);
    assert.deepEqual(report, [
      { name: 'bad', reason: 'token' }, { name: 'extra', reason: 'fields' },
      { name: 'good', reason: 'approval' }, { name: 'old', reason: 'transport' }
    ]);
  });
}

test('the startup notice retries a late hub without delaying the CLI', async () => {
  const { sendReport } = require('../../common/mcp-entries');
  const report = [{ name: 'docs', reason: 'token' }];
  const delays = [];
  let sent = 0;
  assert.equal(await sendReport(report, async body => {
    assert.equal(body, report);
    if (++sent === 1) throw new Error('offline');
    return sent === 3;
  }, async delay => delays.push(delay)), true);
  assert.deepEqual(delays, [2000, 5000]);
});

test('one line per server and no configuration values in the agent instructions', () => {
  const { convertEach } = require('../../common/mcp-entries');
  const report = [];
  convertEach({ ['bad\nname']: null, next: { command: 'private-value' } }, () => {
    throw new Error('private-value');
  }, report);
  assert.deepEqual(report, [{ name: 'bad name', reason: 'shape' }, { name: 'next', reason: 'other' }]);
  assert.doesNotMatch(reportText(report), /private-value/);
});

test('the 64th code point stays whole alongside other startup notices', () => {
  const { convertEach } = require('../../common/mcp-entries');
  const name = 'a'.repeat(63) + '😀';
  const report = [];
  convertEach({ [name + 'tail']: null, other: null }, null, report);
  assert.deepEqual(report.map(line => line.name), [name, 'other']);
  assert.ok(JSON.stringify(report).includes(name));
});

test('server names cannot reorder or break lines in startup notices', () => {
  const { convertEach } = require('../../common/mcp-entries');
  const report = [];
  convertEach({ ['a\x00\x85\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069b']: null }, null, report);
  assert.equal(report[0].name, 'a b');
  assert.match(reportText(report), /- a b:/);
});
