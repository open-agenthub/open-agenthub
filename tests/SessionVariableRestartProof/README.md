# Variable restart on a disposable worker

Dispatch the Quickstart install workflow on this branch with
`prove_provider_switch=true` alone. The regular persistent provider proof
runs this check before the provider changes so that it can reuse the local
model, native runtime and object storage. Recovery and repository fault
scenarios skip it.

The session completes a turn, the owner updates one synthetic variable
without changing its name, and the owner applies the change. The two
shipped tool handlers run inside the agent container against the hub at
each step. The proof checks the pod identity and variable before and after
the restart. Only booleans are printed. The CLI launches separately from
these direct handler calls. For the real CLI child environment check, see
`tests/SessionVariableProof`.
