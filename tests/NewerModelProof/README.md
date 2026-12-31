# Model lists for the newer-model hint

`frontend/src/lib/newer-model.test.js` checks the hint against what the pinned CLIs really list.
To read the lists again after a version bump, install the versions from the runtime Dockerfiles,
put them on PATH and run from the repository root

```sh
node tests/NewerModelProof/read-lists.cjs
```

It uses the runtime's own probe in empty homes with a synthetic key, one CLI after the other. No
account is needed. These are the lists the CLIs ship; the tests mark them as the account's own
where they check a hint, because the hub shows none for an unchecked list. Cursor prints its
models only to a signed-in account and reports no model in use, so it is not covered.

For the composer run Vite on port 5864 from `frontend`, then
`node tests/NewerModelProof/browser.cjs` with playwright-core available (or PLAYWRIGHT set to its
path). CHROMIUM names the browser executable, SHOTS a screenshot path prefix outside the repository.
It compares the button with and without the hint, checks that the mark is visible and not cut off, and
switches by keyboard. BASELINE=1 with UI set to an older frontend takes only the pictures before.
