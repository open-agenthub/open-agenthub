'use strict';

// The file server has to run before a pod-backed upload can arrive. Only the
// provider waits. A lost acknowledgement must retry the same revision.
async function waitForStartFiles({ url, headers, fetch, materializer, format, stopped, paused = () => false, later, launch, failed }) {
  const request = body => fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  async function check() {
    const response = await request();
    if (response.status !== 200) return;
    const { revision, files, timedOut } = await response.json();
    if (timedOut && revision) {
      // Only a runtime that is still polling can return an unused release.
      if (!paused() && !stopped()) await request({ revision, stillWaiting: true });
      return;
    }
    if (!revision || !Array.isArray(files) || !files.length || files.length > 5) return;
    const chosen = files.filter(file => file.id);
    const records = [];
    // A resumed pod may have lost a local file but still have every object-backed one.
    for (const file of chosen) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (stopped()) return;
        try {
          const [record] = await materializer.materialize([file.id]);
          if (!record || record.id !== file.id || record.name !== file.name || record.size !== file.size)
            throw new Error('attachment_batch_invalid');
          records.push(record);
          break;
        } catch {
          if (attempt === 3) {
            await request({ revision, failedId: file.id });
            return;
          }
          await new Promise(resolve => later(resolve, 5000));
        }
      }
    }
    let prompt;
    try {
      prompt = format(records, files.filter(file => !file.id).map(file => file.name));
    } catch {
      await request({ revision, failedId: chosen[0]?.id });
      return;
    }
    if (stopped() || paused()) return;
    const result = await request({ revision });
    if (result.status === 204) return prompt;
  }
  async function poll() {
    if (stopped()) return;
    // The hub may restart while a user is still selecting files.
    // Maintenance can fail and release the same running pod again.
    const prompt = paused() ? undefined : await check().catch(() => undefined);
    if (stopped()) return;
    if (prompt === undefined || paused()) later(() => poll().catch(failed), 2000);
    else launch(prompt);
  }
  return poll();
}

module.exports = { waitForStartFiles };
