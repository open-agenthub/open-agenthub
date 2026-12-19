# Workspace without a header (#648, #649)

The Workspace had two rows of chrome above the conversation: the app's top bar (search,
Settings, sign-out, avatar; 56 px) and the session header (title, details, view switch, Pause,
Share, "⋯"; one row since #551). The sidebar already lists the session with its status, so the
height went to repeating it. In the Terminal view an input line under the CLI ("Message the
agent…") took another row, although the person types into the CLI itself.

## Decision

- **No top bar on any page.** Search moves to the top of the sidebar, keeping ⌘K / Ctrl+K. The
  profile (avatar and name, opening Settings › Profile), Settings and Sign out sit at the foot of
  the sidebar, where account controls are usually looked for. The admin and licence banners stay
  at the top of the content; they are rare and must be seen.
- **A collapsed sidebar is a rail, not nothing.** The top bar held the button that brought the
  sidebar back; without it, a collapsed sidebar would leave no way to Home, search, Settings or
  the profile. The 48 px rail has exactly those, with the Needs-you count on Home.
- **The session's controls are one bar at the bottom,** under the composer, where the hands
  already are. It spans the Files/Browser split, so a phone showing Files still has the view
  switch and the menu. Popovers from it (⋯, Share, Continue locally, Switch provider) open
  upwards.
- **The title is shown in the bar only where no sidebar shows it**: collapsed to the rail, on a
  phone, behind a share link. The details that stood next to the title (status, mode, converted
  from, agent and billing, repository, schedule, expiry, shared by and role) are the first block
  of the "⋯" menu.
- **Phones get the navigation from the bar** (☰, `aria-controls="app-sidebar"`), replacing the
  top bar's "Sessions" button. Below a 520 px view Pause, Resume and Share move into "⋯", so an
  owner's bar is one row at 390 px; anything that still does not fit wraps rather than scrolling
  the page sideways, and the title, sized from zero, gives way first.
- **Files and Browser stay one click away** on a wide view: toggles in the bar, pressed while the
  pane is shown. Below 520 px they join Pause and Share in "⋯"; a phone shows a pane full-screen
  and switches back with the pane tabs above it.
- **The bar stays above an on-screen keyboard.** `interactive-widget=resizes-content` makes
  Chromium resize the page for the keyboard; browsers that overlay it instead (iOS Safari) are
  covered by `--keyboard-inset`, read from `visualViewport` (`lib/viewport-keyboard.js`), which
  pads the bottom of the Workspace so the composer and the bar sit on the keyboard and the
  conversation shrinks. The home-indicator inset is dropped while the keyboard covers it.
- **Keyboard order follows the screen:** banners, conversation, composer, bar. The popovers that
  open upwards from the bar (⋯, Share, Continue locally, Switch provider) take focus when they
  open, keep Tab inside (`lib/focus-trap.js`) and close on Escape, returning focus to the button
  that opened them. Targets are at least 24 px high with a pointer and 44 px on a phone.
- **The Terminal view has no input line.** An Attach button in the bar takes a file from disk by
  the same path as pasting an image into the terminal: uploaded, materialized in the pod, its
  path pasted into the CLI's input without Enter. Voice input stays a Workspace feature — the
  Terminal had none before.
- **Banners keep their place above the view** — decisions (#640), approvals, account notices,
  messages — and toasts (#614) sit at the top right, 12 px from the edge instead of under the
  removed bar, above every pane and popover so the Files or Browser pane never covers one.

## After the UX council (#655)

A multi-model UX review of the first version changed these:

- **The ⋯ menu's keyboard uses one list**: whatever is rendered and enabled right now. Phone-only
  items are `display:none` on a desktop. Counted as first or last, they let Shift+Tab leave the
  menu and sent the arrow keys to an item nobody could see. A menu with nothing to focus (a
  Viewer's details) focuses its labelled panel instead.
- **A key row for the terminal on touch screens** (Esc, Tab, Ctrl-C, ↑, ↓). A phone keyboard has
  none of these. Without the input line (#649) a person on a phone could not leave a CLI menu,
  complete a path or interrupt a command. The buttons prevent `pointerdown`, so a tap does not
  take focus from the terminal and close the keyboard. Below 520 px the row also holds Auto approve
  and Attach, which keeps the bar in one row.
- **The connection state is words, not a colour.** A healthy connection shows nothing.
  "Connecting…" and "Disconnected" show with an icon, which on a phone replaces the status dot in
  the ☰ button. The element stays a live region either way.
- **Which session:** at 1100 px and wider the bar starts with "● Running · title". On a phone the
  ☰ button carries the title.
- **Decision: below 520 px Share stays in ⋯, and the title has a 30 % minimum width.** The council
  asked both for the title to stay readable (S1) and for Share as a 44 px icon in the phone bar
  (S9); at 390 px the bar cannot hold both in one row. Measured in Chromium with the owner's bar
  (☰ + title, view switch, ⋯): with the Share icon the title showed "R…", without it "Refact…".
  The name is what tells the person which session the controls act on, and Share is one tap away
  in ⋯, so the title won. From 520 px Share is back in the bar.
- **The phone's navigation is a drawer on every page.** Stacked above Home or Settings it left the
  sessions list about one row high. Pages without a session get a bottom bar with the same ☰.
- **Short labels on a phone:** Auto approve reads "Auto"; the placeholder is "Message the
  agent…". The full words stay in each accessible name. The account chip lives in ⋯, which has
  the switch and the billing line.

## Compact composer controls (#665)

The owner found the composer's controls too large: at 30 px with a mouse and 44 px on a phone,
attach, microphone, model, account, Auto, Stop and Send made the composer the tallest thing under
the conversation, and with their words the row took a second line.

- **One set of tokens for every control in the row** (`style.css`, `.message-composer`):
  `--composer-target` is the drawn height, `--composer-hit` the minimum hit area and
  `--composer-gap` the space between. With a pointer: 26, 24 and 6 px. On a touch screen: 32, 44
  and 8 px. Both composers (the Workspace's and the chat stream's) and the bar's Attach use them,
  so no control sets a size of its own.
- **The pointer decides, not the width.** `(pointer: coarse)` switches to the touch sizes. A
  narrow desktop window with a mouse gets the compact row; a tablet at 1024 px gets 44 px targets.
  Which labels show is still decided by width, because that is about room, not about the finger.
- **On a touch screen the hit area is larger than the drawn control.** A `::before` on each button
  reaches 6 px above and below (32 → 44) and half the gap sideways; every touch control is at
  least 36 px wide, so 36 + 2 × 4 = 44. Neighbouring hit areas meet in the middle of the gap and
  never overlap. The round Send button is only 32 px wide, so it reaches 6 px sideways and keeps
  2 px more margin from Stop. The account select cannot draw a pseudo-element; a transparent
  border is its hit area and a negative margin of the same size keeps the row laid out by the
  drawn chip. The margin above the row leaves room for the reach, so it does not cover the text
  field.
- **Send is a round paper-plane button and Stop a square mark, at every width** (owner). Queue is
  the same button with a small marker; "Send", "Queue" and "Stop the agent" are the accessible
  names and the tooltips. Stop keeps its border while it can act: a bare grey square read as an
  empty checkbox (council S12).
- **One row at every width.** The row no longer wraps: the model and account chips truncate and
  name themselves in full in their title. Below a 520 px composer the Auto chip keeps "Auto" next
  to its mark instead of the mark alone.
- **The session bar and the terminal key row follow the same rule.** They switched to 44 px by
  width (`max-width: 760px and pointer: coarse`, or any view under 520 px): a tablet at 768 px
  had 26 px targets, a narrow desktop window 44 px ones, and a phone's bar was drawn 44 px high
  (61 px with padding). Now `(pointer: coarse)` alone decides; the bar's controls are drawn at
  32 px with a `::before` reaching 6 px up and down and are at least 44 px wide, because the view
  switch's buttons sit only 2 px apart. The rows' padding keeps the key row's, the bar's and the
  composer's reach apart.
- **The hit area is the drawn square with a pointer, too.** A rounded corner is not hit-tested as
  part of its element, so a 26 px button with a 9 px radius (and the round Send above all) did not
  cover a centred 24 px square; the same `::before` fills it.
- **The text field is one line high while empty** with a pointer (it was two) and grows as you
  type; the placeholder is cut, not wrapped into a scrolled second line. On a touch screen the
  field stays a 44 px target.

Rejected:

- *Smaller targets on a phone* (32 px drawn and hit). WCAG 2.5.8 allows 24 px with spacing, but
  a 32 px button next to another in a moving thumb's reach is where mis-taps happen; #654 sets
  44 px for touch, and the reach keeps that without the drawn size.
- *Measure the hit area from CSS.* `composer-controls.cjs` hit-tests every pixel of the promised
  square with `elementFromPoint`, which is what a tap does; it caught the clipped reach of the
  ☰ button (its own `overflow: hidden`) and the rounded corners, both of which read correctly
  from the computed styles.
- *Hit areas by padding.* A 44 px button with a 32 px drawn background inside needs an inner
  element or `background-clip` on every control, and the borders, hover and the warning state of
  Auto are drawn on the element itself. The pseudo-element leaves all of them as they were.
- *Keep the words "Send" and "Stop" from 640 px.* They cost the row about 90 px; the owner asked
  for the marks only.

## Rejected alternatives

- *Hide the header only while a session is open, keep the top bar elsewhere.* Search would then
  move between two places depending on the page, and a collapsed sidebar on the Home page would
  still need the bar for its expand button. One place for each control was simpler to learn.
- *Merge the session controls into the composer's own control row.* That row already holds
  attach, voice, model, account, auto approve, Stop and Send; adding the view switch, Pause,
  Share and the menu wrapped it to three lines at 390 px, and a viewer, a stopped session or the
  Terminal view has no composer at all — the controls would have needed a second home anyway.
- *Keep the Terminal's input line on phones only.* It was added when xterm.js could not take
  input on a phone keyboard; the hidden textarea it uses now does, and keeping the line on one
  width would mean two ways to type that behave differently (the line had no bracketed paste,
  attachments or queue).
- *Show the title in the bar always.* With the sidebar open it duplicates the highlighted entry
  next to it and costs the bar the room it needs at 1024 px with the Files pane open. From
  1100 px the room is there, and the bar shows it.
- *Keep Share as an icon in the phone bar.* It is a primary action, but with it the title fell to
  its first letter (see above). One tap into ⋯ was the smaller cost.
- *A terminal key row on every device.* With a hardware keyboard it is a row of buttons for keys
  the person already has. It shows on a touch screen and where the view is narrower than 520 px.

## Verification

Vitest pins the positions per role (`session-header.test.js`, `workspace-frame.test.js`,
`session-menu-focus.test.js`). `tests/WorkspaceFrameProof` runs against the real backend in
Chromium:

- the screenshots and target measurements (1440 and 390 px, light and dark, every role);
- the on-screen keyboard check (Android and iOS behaviour);
- the ⋯ menu keyboard and contrast check;
- typing into the terminal on a touch screen through a live session agent;
- the composer controls' drawn sizes and hit-tested hit areas at 1440, 768 and 390 px
  (`composer-controls.cjs`, #665).

The numbers are in the pull request.

## Session problems (#666)

A counted disclosure beside ⋯ uses the same keyboard handling and shows only current problems.
Inline status paragraphs took conversation height even when the person could do nothing about
them. A toast alone would disappear while the problem persisted. Provider replacement and
handover status explain waiting input to shared readers, while the save warning and replacement
controls stay with the people who manage the session.

The last persistence frame is kept per session in the app so a pause from the sidebar or a
conversion from the list gets the same confirmation as the Workspace. A component-local flag
would disappear on navigation. Persisting it to browser storage could resurrect a warning for
a different login or an old run. This remains a client-side precaution, limited to status
received in this tab. The runtime reports recovery on the same socket.

The native modal starts on Cancel and keeps the rest of the app inert, including when opened
over a project move dialog. Live model changes keep the current conversation and skip the
prompt. A restart-mode pick stores a choice for later, so its confirmation says Save anyway.
