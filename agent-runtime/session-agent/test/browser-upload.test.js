const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('workspace uploads keep the selected bytes and respect Files exclusions', async t => {
  const { workspaceUpload } = await import('../../browser/upload-source.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const read = name => workspaceUpload(workspace + '/' + name, workspace);
  await fs.mkdir(workspace + '/reports', { recursive: true });
  const file = workspace + '/reports/data.csv';
  await fs.writeFile(file, 'a,b');
  const staged = await read('reports/data.csv');
  await fs.writeFile(file, 'c,d');
  assert.deepEqual(staged, { name: 'data.csv', bytes: Buffer.from('a,b') });
  await fs.symlink(file, workspace + '/alias');
  await fs.symlink(workspace + '/reports', workspace + '/folder');
  await fs.writeFile(root + '/outside', 'outside');
  for (const name of ['.secrets/token', '.hidden/report.csv', 'reports/.private', '.agenthub/files/data', '.env.local', 'reports/key.pem']) {
    await fs.mkdir(path.dirname(workspace + '/' + name), { recursive: true });
    await fs.writeFile(workspace + '/' + name, 'private');
    await assert.rejects(read(name), /file_source_not_allowed/);
  }
  for (const name of ['alias', 'folder/data.csv', '../outside', 'reports'])
    await assert.rejects(read(name), /file_source_not_allowed/);
  await fs.link(file, workspace + '/copy');
  await assert.rejects(read('copy'), /file_source_not_allowed/);
  await fs.writeFile(workspace + '/large', '');
  await fs.truncate(workspace + '/large', 50 * 1024 * 1024 + 1);
  await assert.rejects(read('large'), /too_large/);
});
