'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { archiveScript, PERSIST_STEP_SECONDS } = require('./state-archive');

// Only the private, already excluded snapshot may be edited. A live CLI appending another
// turn cannot invalidate this scan or see a partially rewritten conversation.
async function redactTree(root, privacy, deadline) {
  deadline.throwIfAborted();
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (privacy.mask(entry.name) !== entry.name) throw new Error('private file name');
    if (entry.isDirectory()) await redactTree(file, privacy, deadline);
    else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(file);
      if (privacy.mask(target) !== target) throw new Error('private link');
    } else if (entry.isFile() && /\.(jsonl|json|log|txt)$/i.test(file)) {
      if (privacy.archiveSafe(file)) continue;
      const input = await fs.open(file, 'r');
      const metadata = await input.stat();
      let output;
      try {
        output = await fs.open(file + '.redacted', 'wx', metadata.mode);
        // Keep memory proportional to one record even for weeks of tool output.
        for await (const line of input.readLines({ encoding: 'utf8' })) {
          deadline.throwIfAborted();
          const clean = privacy.mask(line);
          if (file.endsWith('.jsonl') && clean.trim()) JSON.parse(clean);
          await output.writeFile(clean + '\n');
        }
      } finally {
        await input.close();
        await output?.close();
      }
      if (file.endsWith('.json')) JSON.parse(await fs.readFile(file + '.redacted', 'utf8'));
      // Resume fallback selects the newest rollout. Redacting an older one must
      // not move it ahead of the conversation the user was actually working in.
      await fs.utimes(file + '.redacted', metadata.atime, metadata.mtime);
      await fs.rename(file + '.redacted', file);
    }
  }
}

async function sanitizeSnapshot({ directory, file, driver, privacy, execFile }) {
  const run = (command, args) => new Promise((resolve, reject) =>
    execFile(command, args, { cwd: directory }, error => error ? reject(error) : resolve()));
  await run('timeout', [String(PERSIST_STEP_SECONDS), 'tar', 'xzf', file]);
  const root = path.join(directory, driver.stateDir);
  await redactTree(root, privacy, AbortSignal.timeout(PERSIST_STEP_SECONDS * 1000));
  // Unknown formats (including databases) must still pass the byte scan. Dropping a
  // database on a guess could turn a successful upload into an unusable resume.
  if (!privacy.archiveSafe(root)) throw new Error('unsafe snapshot');
  await run('/bin/sh', ['-c', archiveScript(driver), 'sh', file]);
}

module.exports = { sanitizeSnapshot };
