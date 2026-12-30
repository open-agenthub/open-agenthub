# OIDC startup proof

Run `dotnet run --project tests/OidcStartupProof` with the .NET 10 SDK.
The executable starts a real discovery/JWKS HTTP issuer and real ASP.NET bearer hosts.
It reproduces the old per-request 500 for HTTP metadata with the default HTTPS policy,
then checks startup refusal, unreachable discovery refusal, explicit HTTP opt-in, and
an authenticated request using the issuer's actual signed JWT. No credentials or output
are written into the repository. This focused proof complements the real install proof;
it does not exercise browser login, TLS ingress or an external identity service.

## Real quickstart release

`install.sh` runs after the install-smoke workflow's real quickstart and upgrade-in-place.
It starts a local public-client identity stand-in with discovery, JWKS, S256 code exchange
and rotating offline refresh tokens. The real release refuses an HTTP issuer with HTTPS
metadata required and an unreachable issuer; each failed upgrade is recovered with Helm
rollback. Explicit HTTP opt-in then becomes ready and an exchanged/refreshed access token
reaches the real Admin API. Finally the script restores the original API-key quickstart.
This test-only HTTP setup does not prove public TLS ingress or an external provider's UI.
The stand-in uses the protocol/claims expected from a compatible identity broker; it is
not a verification of every provider's own client configuration.

The refusal check polls current and previous backend logs for up to a minute. It matches
the deployment configuration checksum so that a previous revision cannot satisfy the check.
A single log read can miss a refusal during a restart. On timeout, inspect the printed
log excerpts and pod state before attributing the Helm failure to the issuer.

## Private CA

Dispatch Quickstart install on the branch with `prove_backend_private_ca=true`.
`private-ca.sh` generates a one-day local root and an issuer certificate with the node
IP as SAN. The real checkout backend must fail OIDC startup without the root, then
become ready with `backend.trustedCaConfigMap`. PKCE, refresh and a real authenticated
admin request prove discovery and signing-key TLS retrieval. The ConfigMap is in the
release namespace; no host trust store is modified. The previous release is restored.
Generated keys and logs stay in a temporary directory and are never committed.

The private-CA case also runs the managed `BackendCaProof` client inside the installed
backend container with its actual `SSL_CERT_FILE`. The mounted bundle must contain
exactly the generated private root (no public roots). The same HttpClient must fetch
the private issuer and `https://example.com` successfully. This verifies that the
runtime image retains its public certificate directory alongside the supplied bundle.
