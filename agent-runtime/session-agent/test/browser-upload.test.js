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

test('upload registration and status recover lost replies without a second delivery', async () => {
  const { uploadSelection, waitUpload } = await import('../../browser/upload-source.mjs');
  const ids = [];
  let polls = 0, deliveries = 0;
  const backend = {
    async requestUpload({ id }) {
      ids.push(id);
      if (ids.length === 1) throw new Error('connection lost');
      return { state: 'pending' };
    },
    async uploadStatus() {
      if (++polls === 1) throw new Error('browser_backend_http_503');
      return { state: deliveries ? 'uploaded' : 'approved' };
    },
    async deliverUpload() {
      deliveries++;
      throw new Error('response lost');
    }
  };
  const { id } = await uploadSelection(backend, 'test', 'field', [{ fileId: 'report' }]);
  assert.deepEqual(ids, [id, id]);
  assert.equal((await waitUpload(backend, id, 0.1)).state, 'pending');
  assert.equal((await waitUpload(backend, id, 0)).state, 'uploaded');
  assert.equal(deliveries, 1);
});

test('routine selections stay in fresh output at registration and delivery', async t => {
  const { uploadSelection } = await import('../../browser/upload-source.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'routine-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = await fs.mkdtemp(root + '/output-');
  const file = output + '/result.csv';
  await fs.writeFile(file, 'report');
  await fs.writeFile(root + '/other', 'outside');
  await fs.link(root + '/other', output + '/linked');
  await fs.symlink(root, output + '/alias');
  await fs.writeFile(output + '/.hidden', 'hidden');
  let sources, delivered, beforeDelivery;
  const backend = {
    async requestUpload(request) {
      assert.equal(request.runOutput, true);
      sources = request.files;
      return { state: sources.length ? 'approved' : 'routine' };
    },
    async uploadStatus() { await beforeDelivery?.(); return { state: 'approved' }; },
    async deliverUpload(id, bytes) { delivered = bytes; return { state: bytes ? 'uploaded' : 'changed' }; }
  };
  const send = source => uploadSelection(backend, 'client', 'e1-1', [source], undefined, output);
  for (const source of [{ fileId: 'old' }, ...[root + '/other', output + '/linked',
    output + '/alias/other', output + '/.hidden'].map(path => ({ path }))]) {
    assert.equal((await send(source)).state, 'routine');
    assert.deepEqual(sources, []);
    assert.equal(delivered, undefined);
  }
  await fs.writeFile(output + '/large', '');
  await fs.truncate(output + '/large', 50 * 1024 * 1024 + 1);
  assert.equal((await send({ path: output + '/large' })).state, 'invalid');
  const previous = await fs.mkdtemp(root + '/output-');
  await fs.writeFile(previous + '/result.csv', 'old');
  const stale = await send({ path: previous + '/result.csv' });
  assert.equal(stale.state, 'routine');
  assert.ok(stale.message.includes(output + '/'));
  assert.ok(!stale.message.includes(previous));
  assert.equal((await send({ path: file })).state, 'uploaded');
  assert.equal(delivered.toString(), 'report');
  beforeDelivery = () => fs.link(file, root + '/later');
  assert.equal((await send({ path: file })).state, 'changed');
  assert.equal(delivered, null);
});
