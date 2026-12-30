# Third-party licences proof

Checks the notice of a real frontend build (`docs/third-party-licences.md`) against the source maps
of the same build. The plugin reads the module list; the source maps are written separately, so a
package the plugin overlooks shows up here.

```bash
cd frontend && npm ci
npx vite build --sourcemap --outDir /tmp/dist --emptyOutDir
npx vite preview --outDir /tmp/dist --port 4820 &
node ../tests/ThirdPartyLicencesProof/check.mjs /tmp/dist http://localhost:4820/licenses/third-party.txt
```

It fails when

- a package in the source maps is not in the notice,
- a copyright holder named in a comment of a bundled source file is not in the notice (ported or
  vendored code whose package forgot it), or
- the served file differs from the built one. The status code alone proves nothing: the web server
  answers unknown paths with the start page and 200.

Styles and fonts are not in the source maps. `frontend/build/third-party-licenses.test.js` covers
stylesheets, and the failures of the build, with the real bundler.
