import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deleteProofSession } from './delete.mjs';

export async function proveFileStarts({ chromium, key, api, kubectl, json, ns, until, backendUrl, headers }) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/google-chrome' });
  async function open(path) {
    // Separate contexts make the second visit independent of the original draft and IndexedDB.
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:18881' + path);
    await page.fill('[data-api-key-input]', key);
    await page.click('[data-api-key-login] button[type=submit]');
    return page;
  }
  async function run(missing) {
    const marker = 'START-FILE-' + randomUUID();
    const contents = 'FILE-BYTES-' + randomUUID();
    let id;
    const matches = async () => (await api('sessions')).filter(s => s.title === marker);
    const turns = () => JSON.parse(kubectl('-n', ns, 'exec', 'session-' + id, '-c', 'agent', '--', 'node', '-e',
      'fetch(' + JSON.stringify(process.env.PROOF_MODEL_URL + '/proof/requests') +
      ').then(r=>r.json()).then(rows=>console.log(JSON.stringify(rows.filter(r=>r.start?.marker===' + JSON.stringify(marker) + '))))'))
      .map(row => row.start);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    try {
      let page = await open('/sessions');
      await page.locator('button[data-new-task]:visible').first().click();
      await page.click('[data-agent-option=Claude]');
      await page.click('[data-auth-option=ApiKey]');
      await page.fill('textarea[data-new-task]', marker);
      await page.locator('.task-card input[type=file]').setInputFiles({
        name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(contents)
      });
      await page.locator('[data-attachment]').waitFor();
      let held = false;
      await page.route('**/start-files/0', async route => {
        held = true;
        await gate;
        if (!missing) await route.continue();
      });
      const created = page.waitForResponse('**/api/sessions/with-files', { timeout: 90000 });
      await page.click('[data-submit]');
      const response = await created;
      assert.ok(response.ok(), 'Start with files returned ' + response.status());
      ({ id } = await response.json());
      assert.ok(id);
      await page.getByText('Waiting for one file', { exact: true }).first().waitFor();
      await until(() => held, 'Browser never attempted the held file upload', 180);
      await until(() => json('-n', ns, 'get', 'pod', 'session-' + id).status.conditions
        ?.some(c => c.type === 'Ready' && c.status === 'True'), 'Pod never ready during file wait', 180);
      assert.equal((await api('sessions/' + id)).waitingForFiles?.missing, 1, 'Ready pod did not wait for notes.txt');
      assert.deepEqual(turns(), [], 'The model received the task before file delivery');
      if (missing) {
        const path = new URL(page.url()).pathname;
        await page.context().close();
        release();
        page = await open(path);
        await page.getByRole('button', { name: 'Start without the file', exact: true }).click();
      } else release();
      await until(async () => (await api('sessions/' + id + '/conversation?offset=0&max=500')).entries
        .some(entry => entry.text.includes('Answer ' + marker)), 'No final CLI answer for ' + marker, 240);
      const rows = turns();
      const first = rows.filter(row => !row.result);
      assert.equal(first.length, 1, 'Expected exactly one first model request');
      assert.equal(first[0].copies, 1);
      assert.equal(first[0].missing, missing);
      assert.equal(first[0].hasPath, !missing);
      if (!missing) assert.equal(rows.find(row => row.result)?.result, contents, 'CLI did not read the file bytes');
      assert.deepEqual((await matches()).map(session => session.id), [id]);
      console.log('New task waited with a ready pod and started once', missing ? 'without the missing file' : 'with verified bytes');
    } finally {
      release();
      for (const context of browser.contexts()) await context.close();
      const ids = new Set((await matches()).map(session => session.id));
      if (id) ids.add(id);
      for (const session of ids) await deleteProofSession(backendUrl, session, headers);
    }
  }
  try {
    await run(false);
    await run(true);
  } finally { await browser.close(); }
}
