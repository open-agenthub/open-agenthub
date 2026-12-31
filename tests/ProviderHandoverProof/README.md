# Retry a held Codex handover after an upgrade

Dispatch Quickstart install with `prove_provider_recovery=true` and
`provider_recovery_scope=upgrade` on a disposable worker. This reuses the
native provider proof, local model and synthetic accounts. The backend
Service address survives the rollout.

The first switch runs against the released 1.41.0 backend. Wait for its
specific refusal, replace only the backend with the branch build, then
request Retry. Verify the operation and reviewed text are unchanged, the
target pod and container are the same, and the conversation includes the
handover and queued message once each. The ordinary provider checks then
continue against the fixed backend. Never run this against a deployed hub.
