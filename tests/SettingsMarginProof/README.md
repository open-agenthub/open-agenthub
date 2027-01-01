# Settings spacing in Chromium

Run from the checkout root with Node and a Chromium executable. The fixture serves
the app against local responses for a development administrator. No account is needed.

```sh
npm ci --prefix frontend --ignore-scripts
npm ci --prefix browser-runtime --ignore-scripts
CHROMIUM=/path/to/chromium node tests/SettingsMarginProof/pages.mjs /tmp/settings-after
```

The check walks every personal and administrator tab at 390 and 1440 pixels in light
and dark mode. It checks content padding, heading offset, font size and overflow, then the Add secret target,
keyboard focus and visibility. Screenshots go to the requested directory outside git.
For the baseline, run the same script with the frontend sources from the base revision
in a separate worktree. It writes all the pictures before reporting the missing inset.
