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
  *Changed in #783:* that button is a row of its own at the top of a phone, see `ui-redesign.md`. With
  five views and ⚠ in the bar the 30 % below had become one letter.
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
- **Send is a round button and Stop a square mark, at every width** (owner; the paper plane became
  an up-arrow in #686). Queue is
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
- **The chat-mode composer is the same row** (review of #667). A `uiMode: chat` session's composer
  (`WorkspaceStream`) had a rectangular "Send", a three-line box and the model, account, Auto and
  Shell toggle in a row of their own under it. Both composers now use `ComposerSendButton`, Stop
  is a mark there too, and the session's controls and the Shell toggle move into the composer's
  row; the row under it remains only where there is no composer (a Viewer, a stopped session).
- **A key or chip never shrinks under its label.** With `min-width` set, a flex item may shrink
  below its text, and "Ctrl-C" ran over its border into ↑; the keys and the Shell toggle are
  `flex: none`. `composer-controls.cjs` flags a control whose drawn text is wider than it.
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

## No lines above the conversation (#684)

The Workspace still had four kinds of row between the session and its conversation: a collapsed
"Secrets (n)" disclosure with the grant control, the secret restart notes (variables waiting for a
restart, secrets withdrawn, a schedule with old variables), the git sign-in note and the startup
failure panel. Each took height for as long as its state lasted, on a phone a quarter of the
screen for the failure panel alone.

- **Secret grants are edited in Edit session only.** It had the same control already; it now
  shows it for scheduled sessions too (with the "applies from the next scheduled run" note) and
  sends the grants and the selection with a schedule's other changes, which the hub has accepted
  since #301. A refused grant is the dialog's error, announced as an alert.
  *Rejected: keeping the row collapsed.* Closed it was still a row, and it was the one place a
  grant was saved without a Save step, so the same control behaved two ways.
- **The effective secrets are a read-only list in the ⋯ details** (name · delivery · provenance ·
  inheritance), behind a "Secrets (n)" disclosure, for the owner. A Viewer or Collaborator does
  not see it: the shared-session record (`SharedSessionInfo`) carries no `effectiveSecrets`, and
  they did not see the removed row either. Showing them the names would be new access, which
  this change deliberately does not add.
- **Ongoing states are entries of the ⚠ indicator, each with its action:** *Restart to apply
  secret changes* (two clicks, then the progress-warning dialog when recent state is not saved),
  *Secrets withdrawn* (write again), *Schedule has old secrets* (update schedule), *sign-in
  expired* per git provider (sign in again), and *Session could not start* with the full,
  copyable diagnostic. The outcome of an action is a toast. The secret and git entries are for
  people who manage the session. The startup failure is the owner's too: `SharedSessionInfo`
  carries no `failureReason`, so a Viewer or Collaborator sees the stopped state without the
  diagnostic, as before.
- **The stopped-state bar keeps the failure visible**: it still says "Session could not start",
  and its "View startup failure details" opens the indicator instead of jumping to a panel.
  *Rejected: keeping the failure panel and moving it into the bottom bar.* A diagnostic of a dozen
  lines there pushes the composer area up by the same height it took at the top.
- **Edit session's footer** holds Save, Cancel, the restart choice and one note on when changes
  apply, and stays in view. A scheduled session's note names the next run, since a schedule
  cannot be paused. Saving ends with a toast.
- Settings › Secrets keeps the full restart notes, one per affected session: there they are the
  content of the page, not chrome around a conversation.

## Touch actions and conversation overlays (#670, #671)

- A popover can scroll and its rows sit close together. Reserve the full shared hit height
  inside each menu row on a coarse pointer. Extending a smaller row into its neighbours could
  send a tap to another action. A viewport cutoff missed touch tablets. The text and the
  closed bar keep their sizes.
- Both conversation views float Jump to latest over arbitrary content. Use the opaque panel
  colour at rest and the existing hover colour. A shadow alone leaves table rules and letters
  visible through the button.
- At 768 px the default sidebar leaves exactly 520 px. In a 480–520 px session with the
  sidebar visible, keep the existing action icons beside the tabs and leave terminal tools
  in their separate row. Moving everything back at once would crowd the terminal. The phone
  still needs that space for navigation and the title. Reusing the icons gives direct access
  without adding a label or another row.

The problems.cjs check in tests/WorkspaceFrameProof measures both the ordinary bar and the
bar with warnings, then checks the open popover separately so it cannot hide a missed tap.

## Send arrow and Stop only while a turn runs (#686)

- **Send is a plain up-arrow** in the same round button (owner). Queue keeps its dot, and the
  accessible names stay "Send", "Queue" and "Sending…".
- **Stop is shown only while a turn runs**, in both composers. An idle prompt has nothing to stop,
  and the disabled grey square there read as a control that did not work. The chat composer
  takes "a turn runs" from its stream: the echoed prompt starts it and `result` or exit end it.
  The terminal composer takes it from the runtime's activity frame: `working`, or `waiting` for
  an approval or an answer, because that turn still runs and Stop ends it. The Workspace's
  activity line is not used: it also says "waiting" for a CLI menu at an idle prompt.
- **The slot stays while Stop is hidden** (`visibility: hidden`, out of the tab order and the
  accessibility tree). Rejected: `v-if`, which the chat composer used. On a phone the row is full,
  so Stop's arrival took its width from the model and account chips, and their text shifted at
  every turn start and end. Rejected: an animated width, which moves the same chips, only more
  slowly. The empty slot costs one control's width at the right edge, next to Send.
- **Runtimes without turn hooks keep Stop while connected.** Their activity comes from recent
  terminal output only, so Stop would vanish during a quiet tool run and flash on an idle redraw.
  Rejected: the same output rule as the activity line. Rejected: hiding Stop entirely there,
  which would remove the only interrupt from the Workspace.
- **Chat mode: the activity line sits above the composer**, as in the terminal session's Workspace,
  through a `WorkspaceStream` slot. Mounted under the composer, it moved the whole input row 28 px
  up at every turn start and back at its end (review of #689), so a tap aimed at Send landed
  elsewhere.
- **A focused Stop that hides hands focus to the text field.** Left alone, focus fell to the page
  body, and the next keystroke went nowhere.
- **Ctrl+C ends the turn for Claude.** The Claude driver selects it for Stop (#704). Claude cancels the
  turn without a Stop hook, and the driver counted only Escape, so Stop and "Working…" stayed
  until the next prompt. That bug predates #686; the hidden-when-idle Stop made it visible.

## The suggestion and its accept button inside the field (#703)

The terminal Workspace shows Claude's own next-prompt prediction as grey text in the empty field,
with the hint "→ or Tab to accept suggestion". The hint was a line of its own between the field
and the control row, so the field, the card and the form moved 16 px each time a prediction came
or went, at 1440 and at 390 px alike.

- **The accept button sits at the right end of the empty field.** A suggestion shows only while
  the field is empty, so that width is free at every screen size and with any set of controls.
  The suggestion and the button are an overlay on the field. Neither changes its height: the
  button is drawn at 24 px with a pointer (the field's own height) and 32 px on a touch screen
  (inside the 44 px touch field), and its hit area reaches 24 and 44 px.
- **It is a button, "Tab: accept".** A tap is the only way to accept on a touch screen without a
  keyboard. Like Tab and Right Arrow, it puts the suggestion into the draft and sends nothing. It
  is out of the tab order, because from the field Tab itself accepts.
- **The suggestion is one line with an ellipsis.** Wrapped, a long one ran over the control row.
  Accepting puts the whole text in, and the field grows as it does for typed text.
- **A screen reader gets the suggestion as the field's description** ("Suggested message: …"),
  and one always-mounted status says "Right Arrow or Tab accepts it". A live region inserted
  together with its text is often not read, which is what happened to the old `v-if` line.
- Rejected: *reserving the line while no prediction shows.* It holds still, but costs every
  composer 16 px of conversation for a hint that is usually absent.
- Rejected: *the hint in the control row's flexible gap* (the first version of #706). Nothing
  moved, but on a phone with the microphone the gap was about 4 px wide, so the hint was cut to
  nothing (review of #706). Reserving a minimum width there takes it from the model chip in every
  session, including runtimes that never offer a prediction.

`tests/SuggestionHintProof` measures the form, card, field, row and every control with the
suggestion shown and after Escape dismissed it, hit-tests the button and taps it. The live
Claude CLI produces the prediction, with dictation on and a long model name.

## No toolbar above the conversation; find from the bar (#712)

The terminal session's Workspace kept one strip above the conversation: "Conversation" or "Terminal
history", ⌘ Terminal, ›_ Shell and "Find in conversation…". The view switch in the bar (#655)
already leads to the terminal and the shell, so the strip cost a line of conversation for a label
and a search field. It is gone; each thing it held has a new place:

- **Find** is a magnifier in the session bar, shown while the Workspace view is on, the first
  entry of ⋯ below 520 px, and Ctrl+F (⌘F on a Mac) while the conversation is on screen. It opens
  a row floating over the conversation's bottom edge — field, "n of m", older and newer, close —
  so nothing moves when it opens or closes. Enter and ↑/↓ step only from the field; a focused
  button keeps Enter as its own activation (handled by the row as well, Enter on ✕ stepped back
  instead of closing — review of #713). Escape closes from anywhere in the row.
- **Every occurrence is a hit** ("3 of 7" counts places, not messages), read from the rendered DOM
  so the count matches what is visible; the Copy and Quote buttons and the time stamps are not
  searched. The current hit is centred in every scroller it sits in, innermost first: a tool log
  scrolls inside its own 384 px box, and scrolling only the conversation left line 97 of a
  100-line output out of sight. The conversation's usable bottom is reduced by the find row.
- **Decision: below 520 px find is in ⋯, not a button in the bar.** Measured at 390 px in
  Chromium, a 44 px magnifier wrapped the bar to two rows for the owner (☰ with the title, three
  view tabs, ⋯), a Viewer and a share link (both with "Read-only"); the second row cost 36 px of
  conversation, more than the toolbar gave back. Keeping it in one row would have taken the title
  below its 30 % floor (council S1). Pause, Share, Files and Browser already move into ⋯ at the
  same width; find is the first entry there, and Escape returns focus to ⋯.
- **Above 520 px the bar compacts by measurement, not by a breakpoint.** It does not wrap there,
  and with a long model name, the view switch, Read-only, the account and Files, ⋯ ended past the
  right edge at 600 px (review of #713). When the row overflows, find and the composer-less chips
  go into ⋯ as on a phone, and so does a share link's "Viewer · shared by …" (⋯ always has it);
  the width that was needed is kept, and they come back only once the
  bar has that much room, so they do not flicker at the edge. A breakpoint would have been wrong
  in both directions: the same width fits an owner's bar with a short model name and not a
  Viewer's with a long one. One element renders each control (`v-if`), so the model is loaded
  once instead of by a hidden twin. Enter steps to the
  older match, Shift+Enter to the newer one (also ↑ and ↓), Escape closes and gives focus back. The
  controls use the composer's tokens: 26 px drawn and 24 px hit with a mouse, 32 drawn and 44 hit
  by touch.
- **Find marks matches in place instead of filtering.** The old field hid every message that did
  not match; a match is usually worth reading with the turn around it, and a filtered list cannot
  say which of how many is shown. Words are marked with the CSS Custom Highlight API, which paints
  ranges without changing the DOM that markdown and mermaid rendered; the current match also gets
  an outline, which is all a browser without the API shows. A tool log holding the current match
  opens. Find starts at the newest match, as a chat's search does.
- **The shortcut is left alone inside a terminal**, where the CLI or the shell owns Ctrl+F, and
  a second press while the find field has focus goes to the browser's own find. On a Mac only ⌘F
  is taken: Ctrl+F there moves the caret in a text field.
- **The label** ("Conversation" or "Terminal history") is the conversation region's accessible
  name and find's placeholder.
- **The terminal and shell drawers** (the CLI under the conversation, which a CLI menu notice also
  opens) are toggles in ⋯: "⌘ Terminal below conversation", "›_ Shell below conversation", pressed
  while shown. The view switch shows either at full height; the drawer keeps both in view.
- **Model, account and auto approve of a Workspace without a composer** (a Viewer, a stopped or an
  autonomous session) sit in the bar, as they do in the terminal views. Below 520 px they are in ⋯,
  where the model picker opens in the panel's flow (`placement="inline"`) because the panel scrolls
  and would clip a floating one. The account is named there as well when there is no switch (a
  stopped or autonomous session): only the type, "Subscription", was left on a phone otherwise.
  On a touch screen the chips, the picker's rows and the auto approve confirmation reserve 44 px.
- **The terminal history label** also stands in ⋯'s details ("Conversation from terminal
  history"), only for that source.
- **Toggling a drawer from ⋯ gives focus back to ⋯**, or with a keyboard to the terminal that
  just opened; the item that had focus hides with the panel, and focus fell to the page.

Rejected:

- *Find in the composer row.* A Viewer, a stopped session and an autonomous one have no composer,
  and the composer row is already full on a phone (#665).
- *A find field in the bar itself.* At 390 px the bar holds ☰ with the title, the view switch and
  ⋯; even the magnifier alone wrapped it (above).
- *The find row above the conversation, under the banners.* It would push the conversation down
  while open, the jump the owner asked to avoid, and open far from the button that opened it.
- *Keeping the filter as well.* Two modes for one field; the counted step-through covers what the
  filter was used for.
- *The drawer toggles in the bar.* Next to a view switch that already says "Terminal" and "Shell",
  two more buttons with the same words were the duplication the owner asked to remove.

`tests/ConversationFindProof` measures the conversation, composer and bar before and after, opens
find by mouse, touch and Ctrl+F, and hit-tests its controls, for the owner, a Viewer and a share
link at 1440 and 390 px in both themes.

## One pane beside the chat (#783)

The redesign replaces the Workspace / Terminal / Shell switch, the companion's own tab strip and
the drawer under the conversation with one switch in the bar: Chat, Browser, Files, Changes,
Terminal. The chat is always there on a wide window; one pane opens to its left. A phone shows one
of them at a time.

- **The layout has one shape.** It used to be two templates, with and without a companion. Opening
  the first pane rebuilt everything in the slot, and the live terminal connection was closed and
  opened again. Now panes are shown and hidden around content that stays mounted.
- **The chat keeps 480 px, or the pane covers it.** Measured with a pending approval: at 420 px its
  four buttons took a second row and the composer cut the model's name. Below 900 px of session
  view (a 1024 px window with the sidebar open) a pane takes the whole width, as on a phone. The
  Chat button then shows an orange mark, and says why in its name, while an approval or a question
  waits behind the pane.
- **A pending approval is said once,** by its own row. The activity line with the same sentence is
  kept for screen readers only, and stays visible for a Viewer, who has no such row.
- **Terminal has two tabs, Agent and Your shell.** "Read along" appears for a Viewer only, because
  an owner or collaborator does type into the agent's terminal. The drawer below the conversation
  is gone: the pane shows the same two things at once, with more rows for the CLI's own menus.
- **Changes is in the bar for a session with a repository** and in ⋯ otherwise, since an agent can
  clone one by itself. It is mounted only while shown, because it polls the pod.
- **Chat closes what is open, for this viewer.** Files closed this way stays closed when the agent
  presents its next file, and the browser picture stops streaming. A popped-out browser window stays.
  Uploads and the browser connection survive a switch from one pane to another.
- **A browser the agent starts opens only over the plain chat**, never in place of a pane the person
  is looking at.
- **"Ask for a pull request" is a message**, visible in the conversation. No API opens one, so the
  button does not claim to. It needs a live session, a repository and write access. Streaming (chat
  mode) sessions do not have it yet.
- **The browser pane's bar claims no lock**: "You and the agent share this browser", with *Stop the
  agent* while a turn runs.
- **Auto approve** sits in the composer, which stays beside the terminal. On a phone the terminal
  covers the composer, so its key row shows it.

- **The keyboard goes along.** A pane opened with a key takes the focus, because it comes before
  the bar in the page and Tab led past it. Escape returns to the button that opened it. A mouse
  click moves no focus. The remote browser and the terminals keep Escape for themselves.
- **Find shows the chat first** where a pane covers it.
- **The browser window asked back is shown**, whatever pane is open. A window that is just closed
  leaves the open pane alone.
- **The separator reports the width the pane has**, not the one asked for, so every key press moves it.
- **Without a shell the pane falls back** to the agent's terminal, or to the chat where there is none.

Rejected: *several panes at once.* At 1440 px a third column leaves the chat about 350 px, and the
bar would need a way to say which of them a press closes.

This replaces what #648, #655, #712 and #726 say about the view switch, Files and Browser toggles
and the drawer.
