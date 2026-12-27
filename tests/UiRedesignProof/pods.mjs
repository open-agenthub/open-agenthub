// Stands in for the kubelet: every session pod runs at 127.0.0.1 unless it is annotated with
// proof/phase, which is how seed.mjs shows finished and failed sessions.
import { execFileSync } from 'node:child_process'
const kubectl = (...args) => execFileSync(process.env.KUBECTL, ['--kubeconfig', process.env.KUBECONFIG, '-n', 'agenthub-sessions', ...args], { encoding: 'utf8' })
for (;;) {
  try {
    for (const pod of JSON.parse(kubectl('get', 'pods', '-o', 'json')).items) {
      const phase = pod.metadata.annotations?.['proof/phase'] || 'Running'
      if (pod.status.phase === phase || pod.metadata.deletionTimestamp) continue
      kubectl('patch', 'pod', pod.metadata.name, '--subresource=status', '--type=merge', '-p',
        JSON.stringify({ status: { phase, podIP: '127.0.0.1', podIPs: [{ ip: '127.0.0.1' }] } }))
    }
  } catch (error) { console.error(String(error.message).split('\n')[0]) }
  await new Promise(resolve => setTimeout(resolve, 1000))
}
