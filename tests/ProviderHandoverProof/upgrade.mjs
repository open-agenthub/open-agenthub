import assert from 'node:assert/strict';

// Only the hub changes. The worker must recognise the transcript already on the held pod.
export function upgradeProof({ api, kubectl, json, until, control }) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  const deployment = 'deployment/agenthub-backend';
  const image = json('-n', control, 'get', deployment).spec.template.spec.containers
    .find(c => c.name === 'backend').image;
  const original = 'ghcr.io/open-agenthub/open-agenthub/backend:1.41.0';
  assert.notEqual(image, original);
  function deploy(version) {
    kubectl('-n', control, 'set', 'image', deployment, 'backend=' + version);
    kubectl('-n', control, 'rollout', 'status', deployment, '--timeout=240s');
  }
  return {
    start() { deploy(original); },
    async retry(id, requestId, handover, pod) {
      const route = 'sessions/' + id + '/provider-switch';
      const operation = async () => (await api(route)).operation;
      const held = await until(async () => {
        const state = await operation();
        return state.progress.error && state;
      }, '1.41.0 refusal', 240);
      assert.equal(held.progress.phase, 'target-started');
      assert.equal(held.progress.error, "The target's first native user turn does not match the reviewed handover.");
      assert.equal(held.request.requestId, requestId);
      assert.equal(held.request.handover, handover);
      const identity = () => {
        const target = pod();
        return [target.metadata.uid, target.status.containerStatuses.find(c => c.name === 'agent').containerID];
      };
      const before = identity();
      assert.ok(before.every(Boolean));
      console.log('1.41.0 refused the reviewed first turn with the target running.');
      deploy(image);
      const stillHeld = await until(operation, 'held operation after backend upgrade');
      assert.equal(stillHeld.progress.error, held.progress.error);
      assert.equal(stillHeld.request.handover, handover);
      await api(route + '/retry', 'POST', { requestId });
      return async () => {
        assert.deepEqual(identity(), before);
        const state = await operation();
        assert.equal(state.request.requestId, requestId);
        assert.equal(state.request.handover, handover);
        assert.equal(state.progress.phase, 'completed');
        await until(async () => {
          const page = await api('sessions/' + id + '/conversation?offset=0&max=500');
          const users = page.entries.filter(e => e.generation === 1 && e.role === 'user');
          if (!users.some(e => e.text.includes('QUEUED-AFTER-HANDOVER-1'))) return false;
          assert.equal(users.filter(e => e.text === handover).length, 1);
          assert.equal(users.filter(e => e.text.includes('QUEUED-AFTER-HANDOVER-1')).length, 1);
          return true;
        }, 'one handover and one queued message', 120);
        console.log('PASS: Retry completed the same operation on the same target pod and container with one handover and one queued message.');
      };
    }
  };
}
