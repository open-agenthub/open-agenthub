# Admin overview recovery

Run from the root with a Chromium executable. All API requests stay in the local
fixture. The browser never contacts billing or licensing services.

```sh
npm ci --prefix frontend --ignore-scripts
npm ci --prefix browser-runtime --ignore-scripts
CHROMIUM=/path/to/chromium node tests/AdminOverviewProof/pages.mjs /tmp/admin-after
```

The check returns 503 for each admin tab's first data request. It exercises Retry
by keyboard through a second failure and recovery on the three overview tabs, and a failed refresh on License. It saves
390 and 1440 px light and dark screenshots outside the checkout. To capture the
old pages, copy this proof into a separate worktree of the base revision, repeat
the commands there with a different output directory and append `--before` to
the last command. The baseline records the page errors and exits nonzero.
