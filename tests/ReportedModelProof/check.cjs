'use strict';

// Feed real completed turns through the runtime readers without printing transcript content.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createModelReporter } = require('../../agent-runtime/common/reported-model');
const { exportTranscript } = require('../../agent-runtime/opencode/store-transcript');

async function proof(agent, home, file, expected) {
  const values = [];
  const reporter = createModelReporter({ agent, home, files: fs.promises, env: {}, mask: x => x,
    send: async value => { values.push(value); return true; } });
  reporter.reset(1);
  if (agent === 'OpenCode') {
    const db = new DatabaseSync(path.join(home, '.opencode/opencode.db'), { readOnly: true });
    const row = db.prepare('SELECT id FROM session WHERE parent_id IS NULL ORDER BY time_created DESC LIMIT 1').get();
    db.close();
    exportTranscript({ home, sessionID: row.id, env: {}, onModel: reporter.record });
  }
  await reporter.check(file);
  assert.equal(values.at(-1), expected);
  reporter.reset(Date.now() + 1000);
  await reporter.check(file);
  assert.equal(values.at(-1), null);
  console.log(agent, expected, 'then unknown on restart');
}

(async () => {
  const [base, claudeModel] = process.argv.slice(2);
  const first = pattern => path.join(base, Array.from(fs.globSync(pattern, { cwd: base }))[0]);
  await proof('Claude', base + '/claude', first('claude/.claude/projects/*/*.jsonl'), claudeModel);
  await proof('Codex', base + '/codex', first('codex/.codex/sessions/*/*/*/*.jsonl'), 'gpt-5.4');
  await proof('OpenCode', base + '/opencode', null, 'mock/m1');
  await proof('OpenClaw', base + '/openclaw', null, 'rig/m1');
  await proof('Cursor', base + '/cursor', null, null);
})();
