# Session secret copies after an owner handover

Runs the real backend in API-key and development mode, then in OIDC mode with the local issuer of
`tests/ApiKeyHandoverProof`, against one Postgres and a real kube-apiserver. An admin hands the sessions to a
team-login user, once with and once without stored credentials. The script compares the secret copies of a
paused, a scheduled and a resumed session in the API server. All values are synthetic. No kubelet and no
object storage are needed. Takes less than a minute.

Bring up the API server, the chart's roles and an empty Postgres database as for `tests/SecretCopyOrderProof`, build the
backend, and start `proof.mjs` with the variables listed there (`BACKEND_DLL`, `WORK`, `KUBECONFIG_ADMIN`, `KUBE_CA`,
`KUBE_TOKEN`, `PG`). Port 8090 has to be free for the issuer.

`proof.mjs held` instead ends a backend while its request for a pod is on its way: another backend refuses the handover
until the outcome is known. With `proof.mjs held again` the session is also started a second time in between, which the API server refuses.

`proof.mjs answer` instead covers an answer to a secret request that is stuck when its backend ends: the handover is
refused until the answer has been taken back. It takes three to five minutes, because that clean-up waits as long.

The script first empties the namespace `agenthub-sessions`: use a disposable API server only.
