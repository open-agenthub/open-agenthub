# Two replicas updating the same session secret copies

Runs two real backend processes against one Postgres and one real kube-apiserver. `proof.mjs` starts
both backends itself; backend A talks to the API server through a proxy in the script that can hold
one write while backend B goes on. There is no kubelet, so pods stay Pending, which these paths
do not need. All values are synthetic. Takes about a minute. The last part ends backend A in the middle of a
write and starts it again with a short repair delay (3 s instead of 120 s).

1. A kube-apiserver with etcd (skill `rootless-kube-apiserver-admission-proof`), the namespaces `agenthub` and
   `agenthub-sessions`, and the chart's roles, applied once with and once without `-n agenthub`.
2. A Postgres with an empty database (skill `rootless-postgres-backend-tests`).
3. `dotnet build backend/AgentHub.Api.csproj -c Release`, then:

```bash
BACKEND_DLL=$PWD/backend/bin/Release/net10.0/AgentHub.Api.dll WORK=$(mktemp -d) \
KUBECONFIG_ADMIN=<admin kubeconfig> KUBE_CA=<ca.crt> KUBE_TOKEN=$(kubectl -n agenthub create token agenthub-backend) \
PG='Host=127.0.0.1;Port=54329;Username=postgres;Database=proof' node tests/SecretCopyOrderProof/proof.mjs
```

`KUBECTL`, `KUBE_SERVER`, `NS` and `BASE_PORT` override the defaults. Start again with an empty
database and namespace after an aborted run.
