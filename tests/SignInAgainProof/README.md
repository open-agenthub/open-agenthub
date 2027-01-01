# When a refused request starts the sign-in (#927)

The built page in Chromium with the real OIDC client, a stand-in for the hub's API and one for the
sign-in provider. Counts how often the page leaves for the provider.

```bash
(cd frontend && npx vite build --outDir <dir>)
node tests/SignInAgainProof/proof.mjs <dir>   # needs the package playwright
```

- A request that is refused late, after a newer one was answered: nobody leaves the page. Once for
  sessions, once for projects, whose refusal can also be overtaken by the sessions.
- An expired sign-in, all requests refused: one way to the provider, and the page comes back to where it was.
- The provider does not answer: the notice stays, and its button starts the sign-in later.

Against the page of a version before #927 the late refusals lead to the provider.
