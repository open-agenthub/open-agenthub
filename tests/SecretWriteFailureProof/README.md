# Kubernetes write failures are logged by kind and status

Runs a real backend process (Production environment) against a real kube-apiserver. A throwaway
ValidatingAdmissionPolicy refuses writes with a message that repeats the object. The script checks the HTTP
answers, the backend's log and what the support bundle would keep of that log. All values are synthetic.
Takes about half a minute. The policy is removed again; use a disposable API server only.

Bring up the API server, the chart's roles and Postgres as for `tests/SecretCopyOrderProof`, build the backend, then:

```bash
BACKEND_DLL=$PWD/backend/bin/Release/net10.0/AgentHub.Api.dll WORK=$(mktemp -d) \
KUBECONFIG_ADMIN=<admin kubeconfig> KUBE_CA=<ca.crt> KUBE_TOKEN=$(kubectl -n agenthub create token agenthub-backend) \
PG='Host=127.0.0.1;Port=54329;Username=postgres;Database=proof' node tests/SecretWriteFailureProof/proof.mjs
```
