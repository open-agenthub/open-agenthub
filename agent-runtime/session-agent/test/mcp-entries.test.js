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
