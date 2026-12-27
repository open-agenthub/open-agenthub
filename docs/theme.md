# Light and dark theme

Settings → Interface → Theme offers System, Light and Dark (#609). System is the default and
follows the operating system's `prefers-color-scheme`, also when it changes while the page is open.

## One token file, no colours in components

Every colour the web app draws comes from a CSS custom property in `frontend/src/theme.css`. The
dark palette sits on bare `:root`; the light one on `:root[data-theme="light"]`. Components use
`var(--…)` only, and translucent tints are `color-mix()` of a semantic token (`--warn`, `--danger`,
`--accent`), so a warning banner stays a warning in both themes without its own light variant.

Rejected: a light stylesheet that overrides component selectors. Each of the ~150 literals spread
over 40 components would need a twin rule, and every new component would ship dark-only without
anyone noticing. `src/theme.test.js` instead fails on any colour literal outside `theme.css`,
checks that both blocks define the same tokens (a token missing from the light block silently
keeps its dark value), and checks text/background token pairs at 4.5:1 in both themes.

The companion panes (Files, Browser, diff) keep their own cooler `--pane-*` family, as before;
each theme gives them values of its own rather than merging them into the page surfaces, so the
conversation and its companion still read as two areas. The palettes themselves are recorded in
docs/design/ui-redesign.md.

## No flash on load

`public/theme-boot.js` is a classic script in `<head>`. It reads the stored choice, resolves
"system" with `matchMedia`, and sets `data-theme` on `<html>` before the stylesheet applies, so the
first frame is already in the right theme. It is a file rather than an inline script so that an
ingress adding a Content-Security-Policy without `'unsafe-inline'` does not silently disable it.
`main.js` applies the theme again as a fallback (a cached old `index.html`): that case flashes
once instead of staying wrong.

## Stored in the browser, not the user profile

The choice is kept in `localStorage` (`agenthub.theme`), like the preferred interface. Rejected: a
server-side user preference. It is only known after sign-in and an API call, so every load would
paint the default theme first and then switch, which is the flash this feature must avoid; a
cookie the backend could read would need the frontend's nginx to template `index.html`. The
consequence is that a second browser or device starts at System until the user picks there too.

## Terminal and diagrams

xterm draws on a canvas and takes literal colours, so `lib/theme.js` holds an ANSI palette per
theme and the terminal is re-themed in place on a switch. The light palette darkens yellow and
white, which CLIs print assuming a black background and which vanish on white. On top of that,
`minimumContrastRatio: 4.5` makes xterm lift any colour a CLI sends as 24-bit RGB until it reaches
4.5:1 against its cell background, which no fixed palette can cover. A CLI that paints its own
background colours (a dark diff block, for example) still paints them; that is the CLI's theme.

Mermaid 13 resolves its SVG colours through host CSS variables. Map those to the same
tokens as the surrounding Markdown so a theme change reaches existing diagrams without
reparsing them. The old themeCSS option was removed. Sequence participants still have
literal palette attributes, so a scoped rule supplies their neutral fill and outline.
Diagram-specific colours outside this mapping can retain their initial theme until redraw.

A Gantt chart scales a 1200-unit canvas to the conversation. Enlarging text after layout
would leave the bars and section gutter too small. Configure those sizes together before
layout and let narrow panes scroll within the chart. Safe centring keeps the first column
reachable when the chart is wider than its container.
