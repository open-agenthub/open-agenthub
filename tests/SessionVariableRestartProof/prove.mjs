import assert from 'node:assert/strict';
import { deleteProofSession } from '../ProviderSwitchProof/delete.mjs';

// The disposable provider rig supplies a real interactive CLI, checkpoint storage and a local model.
export async function proveVariableRestart({ api, kubectl, json, ns, until, backendUrl, headers }) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  const name = 'RESTART_PROOF';
  const save = (id, value) => api('secrets', 'POST', { id, name, delivery: 'env', value });
  const variable = await save(undefined, 'synthetic-first');
  const project = await api('projects', 'POST', { name: 'Variable restart proof', secretIds: [variable.id] });
  let id;
  try {
    ({ id } = await api('sessions', 'POST', { title: 'Variable restart', projectId: project.id,
      mode: 'Interactive', agent: 'Claude', authMode: 'ApiKey', prompt: 'SWITCH-PROOF-970' }));
    const pod = 'session-' + id;
    const route = 'sessions/' + id;
    await until(async () => (await api(route + '/conversation?offset=0&max=500')).entries
      .some(entry => entry.text.includes('Answer SWITCH-PROOF-970')), 'initial CLI turn');
    const original = json('-n', ns, 'get', 'pod', pod).metadata.uid;
    // Run the shipped handlers with the pod's own client. Only booleans leave the container.
    function check(restarted, pending) {
      const probe = `
        import { SessionsBackendClient } from '/opt/session-agent/sessions/client.mjs';
        import { listSecrets, requestSecret } from '/opt/session-agent/sessions/secret-request.mjs';
        const client = new SessionsBackendClient();
        const name = 'RESTART_PROOF';
        const item = (await listSecrets(client)).secrets.find(s => s.name === name);
        const answer = await requestSecret(client, { name, waitMinutes: 0 });
        const hint = s => s.restartRequired === true && /restart/.test(s.note);
        console.log(JSON.stringify({ present: item.present, provided: answer.status === 'provided',
          first: process.env[name] === 'synthetic-first', second: process.env[name] === 'synthetic-second',
          listHint: hint(item), requestHint: hint(answer) }));
      `;
      const result = JSON.parse(kubectl('-n', ns, 'exec', pod, '-c', 'agent', '--', 'node', '--input-type=module', '-e', probe));
      assert.deepEqual(result, { present: true, provided: true, first: !restarted, second: restarted,
        listHint: pending, requestHint: pending });
      console.log('Variable restart proof', result);
    }
    check(false, false);
    await save(variable.id, 'synthetic-second');
    assert.equal(json('-n', ns, 'get', 'pod', pod).metadata.uid, original);
    check(false, true);
    await api(route + '/apply-resources', 'POST');
    await until(async () => {
      const current = json('-n', ns, 'get', 'pod', pod);
      return current.metadata.uid !== original && current.status.phase === 'Running'
        && (await api(route)).phase === 'Running';
    }, 'replacement session pod');
    check(true, false);
    console.log('PASS: changed variable warned in both tools until the new session pod started.');
  } finally {
    if (id) await deleteProofSession(backendUrl, id, headers);
    await api('projects/' + project.id, 'DELETE', undefined, 204);
    await api('secrets/' + variable.id, 'DELETE', undefined, 204);
  }
}
