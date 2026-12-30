# Third-party licence notices of the web app

The frontend build puts code from npm packages into its bundle, and the minifier removes the
comments that carry their copyright. MIT, BSD, ISC, Apache-2.0, MPL-2.0 and the OFL all ask for the
notice with every copy, and an image or a page load is one. The build therefore writes
`/licenses/third-party.txt` (`frontend/build/third-party-licenses.js`). The hand-written files next
to it cover what the build cannot know, such as source code adopted into this repository.

## What the notice contains

- Every package with a module in the bundle: scripts, stylesheets and fonts, with version, licence
  and source address. The address also meets the MPL-2.0, which asks for the way to the source.
- All licence, notice and third-party files of the package, and those of code vendored in its
  subfolders (noVNC carries pako).
- Texts that exist only elsewhere in a package, listed in `EXTRA_TEXTS`: the MPL text of noVNC and
  the headers of files with holders of their own.
- The build tools whose generated helpers end up in the bundle.

## When the build fails

A licence outside `ALLOWED_LICENSES`, a package without a licence text of its own, generated code of
unknown origin, or an `EXTRA_TEXTS` path that no longer exists stops the build with the list of
packages.

Only a file named like the package's own licence counts (`LICENSE`, `LICENCE.md`, `LICENSE-MIT`,
`COPYING`). `NOTICE` and `THIRD_PARTY_NOTICES` are collected, but they can hold only the terms of
other people's code: with any file accepted, Mermaid could lose its `LICENSE` and the build would
still pass. A file with an unknown name fails too, so that somebody looks at it.

When a package really ships no text, first ask its authors or take a version that does. Otherwise add
`'name@version': 'reason'` to `LICENSE_TEXT_EXCEPTIONS`; the reason is printed in the notice. The
entry holds for that version only, and the build fails once the package has a text again. The list is
empty today.

To allow a new licence, check that it can be combined with the AGPL-3.0 and what it asks for, then
add its SPDX id. The comparison is literal. `(MIT OR GPL-3.0-only)` fails although one side would be
fine, because somebody has to choose the side; add the expression as it stands once that is done.

## Rejected alternatives

- **A published licence plugin.** They take one licence file from the root of each package. That
  misses pako and the DES cipher in noVNC and the ports that Mermaid lists in
  `THIRD_PARTY_NOTICES`, which would have needed the same code around the plugin.
- **The production dependency tree** instead of the module graph. It lists packages that never reach
  the bundle and misses the helpers of the build tools, which are development dependencies.
- **A notice file in the repository.** Every dependency update would have to regenerate it, and one
  that forgets ships the wrong versions without any error.
- **A warning instead of a failed build.** Nobody reads the log of a build that passes.

## Limits

The check trusts the `license` field and the name of the licence file. It does not compare the field
with the text or judge what the file says. It covers the web app
only, not the operating system packages and tools in the container images.
