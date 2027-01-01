'use strict';

// The file server has to run before a pod-backed upload can arrive. Only the
// provider waits. A lost acknowledgement must retry the same revision.
async function waitForStartFiles({ url, headers, fetch, materializer, format, stopped, later, launch }) {
  const request = body => fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  async function check() {
    const response = await request();
    if (response.status !== 200) return;
    const { revision, files } = await response.json();
    if (!revision || !Array.isArray(files) || !files.length || files.length > 5) return;
    const chosen = files.filter(file => file.id);
    let records;
    try {
      records = chosen.length ? await materializer.materialize(chosen.map(file => file.id)) : [];
      if (records.length !== chosen.length || chosen.some(({ id, name, size }, i) =>
        records[i].id !== id || records[i].name !== name || records[i].size !== size))
        throw new Error('attachment_batch_invalid');
    } catch {
      await request({ revision, failed: true });
      return;
    }
    const prompt = format(records, files.filter(file => !file.id).map(file => file.name));
    if (stopped()) return;
    const result = await request({ revision });
    if (result.status === 204) return prompt;
  }
  async function poll() {
    if (stopped()) return;
    // The hub may restart while a user is still selecting files.
    const prompt = await check().catch(() => undefined);
    if (stopped()) return;
    if (prompt === undefined) later(poll, 2000);
    else launch(prompt);
  }
  return poll();
}

module.exports = { waitForStartFiles };
