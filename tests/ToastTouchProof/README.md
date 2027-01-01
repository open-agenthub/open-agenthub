# Close button of short messages on a touch screen (#1041)

Opens the real page in Chromium at 390 px (touch) and 1440 px (mouse) in both themes and shows one message, then three, of one
and of several lines. It asks the browser what lies under a grid of points: every point of a 44 x 44 px square around the
close button has to belong to that button, no point to another message, and the text has to stay selectable. Then it closes
the middle message near the corner of its square. With a mouse nothing changed; there it checks the 24 px of the button itself.

The hub is not needed; its answers are stubbed. Start the frontend (`npx vite --port 5173 --strictPort --host 127.0.0.1`), then:

```sh
CHROME=<chromium> PLAYWRIGHT_FROM=<dir with playwright-core>/ OUT=<dir> node proof.mjs
```

Screenshots go to `OUT`, never into Git.
