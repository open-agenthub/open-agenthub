# UI redesign (#783): plan and decisions

The owner drafted eleven desktop and eight phone screens. This file maps them to what the product
does today, records where every existing capability goes, and names the places where the drawing
promises something the backend does not do, with the honest variant. Work lands on
`feat/ui-redesign` in one pull request per phase; `main` and the stable chart stay as they are
until the owner decides.

## Where the drawing and the product disagree

| Drawn | What is true today | What we build |
|---|---|---|
| Browser work **as a routine** | A scheduled run has no browser: the pod gets `AGENTHUB_BROWSER_ENABLED=0` and `KubernetesBrowserService` refuses it. | *As a routine* says "A routine has no browser. It can read pages that need no sign-in, but it cannot click, type or sign in.", and the examples that need one are not offered. Giving scheduled runs a browser is a backend feature of its own. It came later: [`scheduled-browser.md`](../scheduled-browser.md). |
| "Ask me before the agent sends / spends / deletes" | No policy knows what sending or buying is. Approval works per tool call. | The three checkboxes add plain sentences to the session's instructions (`systemPrompt`), under the heading *Tell the agent to ask before it…* with the note "An instruction to the agent, not a lock." |
| The same boxes on a routine | A scheduled run has no `decision_request` and nobody answers its approvals. | On a routine the heading reads *Tell the agent not to…* and the sentence says: do not do it, report it in the result. |
| Shield button "Asks first", tooltip "before sending, buying or deleting" | Auto-approve off: every tool the session has not been allowed is asked. On: nothing is asked. | "Asks first" / "Auto-approve on", the existing toggle with its confirmation and root warning. Tooltip: "Asks before using a tool you have not allowed." |
| "14 of 23", "About 3 minutes left" | No agent reports counts or durations. | No estimate, ever. A progress card appears only where the agent keeps its own step list in its transcript, as "4 of 10 steps", and counts only calls the CLI confirmed. Claude Code 2.1.355 switches its list tools off unless `CLAUDE_CODE_ENABLE_TODO_TOOLS` is set, which our runtime does not do, and Codex 0.180.0 offered no plan tool in our check, so today no session shows the card (#796). Without a list, the activity line stays. |
| Sidebar line "Downloading, 14 of 23" | The session list knows phase, open question, next run, failure, last activity. | "Running · Claude", "Waiting for your answer", "Your turn", "Next run Mon 07:00", "Finished today", "Cannot start". |
| "12 pages changed, pull request is ready" + *Review* / *Open file* | The list carries no result. | Title, project and finish time, one *Open* action. A stored one-line result is a possible later backend change. |
| *Working now* with "6 min" | A session idle at its prompt is "Running" too, and last activity is when a person last used it. | *Running now* with "Last used 6 min ago"; unattended runs say "Started". |
| Browser bar with address, back, reload | The pane shows the real Chromium window, which has its own. | No second, dead address bar. |
| "Agent steers" / "Take over" | There is no control lock: person and agent can act at once. | The bar says "You and the agent share this browser". While a turn runs it offers *Stop the agent*, the existing interrupt. |
| "Undo" after answering | An answer reaches the agent at once. | No undo. |
| "Thinking effort: Low / Medium / High" | The model catalog lists efforts, but no API sets one. | The model picker ships without effort. Effort follows as its own change with a proof against each pinned CLI, and only for the CLIs that pass. |
| "Model for the next message" | The switch changes the session, from the next message on; some CLIs need a restart. | "Model from the next message on", with the existing restart notes. |
| *Create pull request* | No such API. | No button. For a while *Ask for a pull request* sent the agent a message; the owner had it removed (#857): writing the same sentence is as quick, and the button took room in the bar. |
| "Read along" on the agent terminal | Owners and collaborators can type there. | "Read along" for viewers only. |
| "Keys are stored for you alone and never shown again" | The web app never shows a stored value, but a collaborator with terminal input can read the secrets of a session shared with them, and a cluster administrator can read Kubernetes secrets. | "This page does not show a stored key again." |
| *Add a file* on New task | Files belong to a session, which does not exist yet. | Left out at first. Later: start, upload, then send the task. |
| "Search index", GitHub letters, sample sessions | Sample content. | The person's saved MCP servers and configured providers. |
| "2 sessions failed to start" + *Remove both* | Deleting works per session. | Same line; removing names the sessions and asks first. |

## Where everything lives afterwards

| Capability today | New place |
|---|---|
| Give an agent a task / New session form | **New task**; every present field stays, under *Developer settings* or *More options* |
| Autonomous mode | New task → *More options* → "Work on its own, without waiting for me" |
| Home: Needs you | **Inbox**, question cards; keyboard map unchanged |
| Home: running, sessions, shared with me | Inbox → *Running now*, *Finished since yesterday*; **All sessions**, shared ones marked |
| Home: API cost, top spend; Usage & cost | **Usage & cost** in the sidebar. It was in the account menu first; the owner looks at it too often for that (#826) |
| Sidebar search, ⌘K | Search field on Inbox and All sessions; ⌘K everywhere; icon on the collapsed rail |
| Projects: new, reorder, rename, colour, secrets, share, delete | Same menu on the project heading in the sidebar |
| Session row actions (pause, resume, duplicate, edit, share, organise, delete) | Same row menu; All sessions |
| Scheduled sessions | **Routines** (next run, edit task, pause by editing, delete) and All sessions |
| Getting started | Last row of the sidebar's navigation (#857). It is read once; the first visit opens it by itself |
| Sign out, version, GitHub link | Account menu at the foot of the sidebar |
| Workspace / Terminal / Shell | Bottom bar: **Chat**, **Terminal** with *Agent* and *Your shell* tabs |
| Files, Changes, Browser (pop-out, drag, resize) | Bottom bar: **Files** with a search by name (in a narrow pane the list and the open file take turns at the full width), **Changes** (sessions with a repository), **Browser**; opens beside the chat; the button of the open one closes it. **Terminal** takes the chat's place at every width instead (#826): beside each other both showed the same turn, each at half the width. Chat carries a mark while the agent waits, and comes back with its draft and at the newest message. **F6** leaves the terminal for its button, since Tab and Escape belong to the CLI; the tab row says so while the terminal has the focus |
| Model switch, account, attach, dictation, stop, queue, slash commands, suggestions | Composer, same components |
| Auto-approve | Composer shield button; in the bar when the terminal fills the view |
| Find, problems, messages, edit, provider switch, continue locally, secrets list, runtime update, convert | Bottom bar's ⋯ menu; problems keep their own mark |
| Approvals, CLI questions, sign-in, decisions, secret requests, stalled turn | Next to the composer, as now |
| Credentials, Git accounts, MCP servers, chat apps | Settings → **Connections**, one overview over the same panes; their `/settings/...` addresses keep working |
| Profile, interface, secrets, skills, API tokens, webhooks, connect to AgentHub | Settings |
| Users & seats, session defaults, org MCP, limits, skill publishing, billing, licence | Settings → Admin, unchanged |
| Shared links, read-only and collaborator roles | Same views with the same limits |
| Banners (insecure mode, no admin, data from API-key mode) | Unchanged: they are safety notices |

"New" means new screens over existing data: Inbox, Routines and Connections need no new endpoint.

## New task

- **It asks what every task needs first**: the text, a few examples under it, the session's name and
  project, the agent with its billing and model, when it runs and the rules. The MCP servers and the
  *Developer settings* come after that (#826, #857). On a desktop the
  agent and *When* stand side by side under the name and project; beside the text, *When* pushed the
  agent below the screen.
- **There is no kind of work.** The page first asked for *Browser work*, *Code* or *Research*. The hub
  never stored it, it only picked examples and showed the repositories, and the owner did not want to
  sort a task before describing it. What the cards said about the browser is now said where it matters:
  at the text when the hub has none, at *When* for a routine.
- **The link to Settings → Connections opens a second tab**, because the half-written task lives in
  this one. On the way back the page reads logins, accounts and tokens again and keeps the choices
  already made. The repository list is read again too: the same provider can now show another account.
- **"Run as root" with auto approve is warned of in the bar with *Start task***. Auto approve sits in
  the closed *More options* and can be on by default, so a warning next to it was never seen.
- **A half-written task waits (#857).** The page stays alive while another one is shown, until the task is
  started or cancelled. *New routine* and a project's + change only the time and the project in it. A task the
  guide has filled in gets a page of its own and goes when it is left; otherwise it came up again under the next
  *New task*. A secret that is typed but not saved is dropped on leaving. *Rejected: saving the fields and
  filling them in again.* The page has over thirty, some with defaults that arrive later.
- **An example never costs the person's text.** *Undo* brings it back, also after several examples,
  until they write on.
- **The rules are sentences in the session's instructions**, ticked by default as drawn, so a session
  started with this page carries them unless the person unticks them. The page calls them "An
  instruction to the agent, not a lock."
- **The page shows the exact sentences** under *Adds to the instructions*. For a routine it also
  points out when the task asks for what a rule forbids ("send it to the team"). It never unticks a
  rule by itself. The check knows a few English and German verbs and can miss a wording; the rule
  still applies then.
- **What will happen stands next to the button**: when, rules, agent and billing, each leading to its
  setting. On a phone all three are below the screen, and a task could be started without seeing them.
- **One list of rules for every task**: sends, pushes, spends, deletes. With a list per kind, *pushes*
  was missing outside *Code*, although every session gets the Git tokens. They are chosen under
  *Developer settings*, which every task has, because they are sent with every task.
- **An example replaces the text and offers Undo.** Asking first would cost a click each time.
- **A routine without a time has no schedule.** The last time is not kept: it was saved although the
  person had just cleared it.
- **The rules count against the limit of the instructions**, and for a routine they are fixed once it
  is saved. The page says both. It says what the agent is asked, not what it will do.
- **A task needs no title.** Without one it is named by its first words. "Session" for every
  untitled task made the list unreadable.
- **Repeat and time are words over the same cron expression.** One the words cannot say keeps its
  own field, so editing an old schedule never rewrites it. The Routines page uses the same words.
- **"Work on its own"** is the Autonomous mode and is offered for *Now* only.
- **When the hub refuses the session, the section with the field opens** and the field takes the focus, wherever
  it is (`lib/error-field.js`). *More options* used to open for every reason, also when the field was elsewhere.
- **The system prompt is folded under the text (#857).** Both tell the agent what to do. It opens by itself when
  it holds something, so rules that apply are never hidden.
- **MCP servers have a section of their own above the developer settings (#857)**, the same one in *Edit session*. They were
  folded away in the developer settings, but tools and data matter to people who never touch a repository.
- **One section *Developer settings* holds secrets, repositories and Git access, for unattended tasks also the
  allowed tools and commands (#857).** Repositories first stood in the open under *Development*, with the
  developer settings below it: two names for the same thing, the second box nearly empty. The closed section says
  how many repositories and secrets are chosen, and a connected Git provider opens it.
- **Image, CPU, memory and root are under *More options* (#857).** Few people change the container.
- **The bar names the hub's part and the agent's part**: "Auto approve · 4 ask-first rules". It used to say "Asks
  before 4 things" beside a ticked *Auto approve*, but the rules are instructions and stop nothing. *Start* waits for a half-entered secret, and says so with a way to it, because the
  section can be closed over it.
- **The "?" at Project is a button, not a title tooltip (#857).** A title shows neither on touch nor on keyboard
  focus. It uses the guide's glossary, so the word is explained the same way in both places.

Rejected: *showing repositories only when the text looks like code.* A wrong guess would move the
field while someone is typing.

## Connections

The first tab of Settings, at `/settings/connections` (#826). It was a page of its own in the sidebar, but
it is set up once and then rarely opened. `/connections`, the address of the release candidates, still leads there.

One row per agent, Git account, tool and chat app: its state, and one button that opens the settings
pane that already holds it. No new endpoint, and the `/settings/...` addresses keep working.

- **A stored key is not a working key.** The hub knows that a key is stored, not that the provider
  still accepts it. The row says *API key stored*. The drawn "Signed in" for every row would send
  someone looking for the fault everywhere but at an expired key. A sign-in the hub has seen
  refused is shown as a fault.
- **A state that cannot be loaded is not "Not connected".** The row says that it could not be
  loaded; otherwise a short outage reads as a lost sign-in, and the person signs in again.
- **A token that would be replaced is announced first.** The hub keeps one token per server and
  label, and this form has no label, so a second token for a server would silently take the place
  of the first. While the stored tokens cannot be read, the form does not send at all, and the list
  is read again right before each write, because another tab may have added one. The hub keeps the
  type of a token it replaces, so the form shows that type and locks it.
- **What the hub has switched off says so** and names who can change it, instead of offering a
  button that leads to an empty pane.
- **"Stored for you alone and never shown again" is not used.** Agents use the key
  in their sessions, so the promise goes further than the hub does. The page only says that it does
  not show a stored key again.

## Phone

The drawing puts the conversation first. What it needs, in this order:

1. **The session's name has a row of its own at the top.** It shared the bottom bar with up to five
   views, ⚠ and ⋯, and with all of them one letter was left. The council had kept everything in
   one row to save height; step 2 gives that height back while reading.
2. **Both bars leave while reading down the conversation** and come back on scrolling up, at the end, and
   whenever something needs an answer. A bar that holds the focus or an open menu stays. The way
   back is a button too, because not everyone scrolls. Near the end they stay: the room they give
   would by itself reach the end and bring them straight back.
3. **With the keyboard open only the composer stays** below the conversation.
4. **The browser sits above the chat** instead of covering it, with *Take over* and full screen.
5. **A question is a sheet at the bottom**, in the place of the composer, with the answers at full
   width. *Later* sets it aside: a decision can wait for hours, and until then the person may want to
   write to the agent. The CLI's own menus and approvals keep the composer below them.
   A question that arrives while someone writes does not open: the sheet would take their field and
   the letters typed next. It is read out and waits as *Review question*. After an answer the focus
   goes to the next question or back to the composer, and the draft is kept.
6. **New task starts with the text**, on a phone as on a desktop. When, rules and agent
   stay next to *Start task*, as links to their settings.

Different from the drawing: ☰ instead of "‹", because it opens the navigation over the session and
does not leave it. The view switch and ⋯ stay in the bottom bar: a phone without them could reach
neither files nor terminal. No progress bar ("14 of 23"), as on the desktop: the hub does not know it.

## Inbox count

The headline and badge count what blocks an agent: decisions, approvals, open CLI questions. Today
the badge also counts failed sessions and finished turns. Those move to *Finished since yesterday*
("Your turn") and to the problem line, so nothing disappears, but the number gets smaller. Counting
everything was rejected: "Two agents need an answer" would be false for a session that failed.

## Tokens

The design has two palettes of nine roles. They replace the *values* in `theme.css`; token names
stay, so components change colour without being edited, and `theme.test.js` keeps guarding contrast.

| Role | Light | Dark | Existing tokens |
|---|---|---|---|
| Page | `#FFFFFF` | `#15173B` | `--bg`, `--panel` |
| Side, cards, composer | `#EDF0FF` | `#0E1030` | `--sidebar`, `--panel-2`, `--pane-*` |
| Text | `#15183D` | `#F2F3FF` | `--text`, `--strong` |
| Muted | `#52567D` | `#ABB0DA` | `--muted*`, `--faint` |
| Hairline | `#DBE0F7` | `#303466` | `--border*` |
| Action | `#2746E6` | `#8EA1FF` | `--accent` |
| Running | `#1B7140` | `#5FD68B` | `--running` |
| Selected, own message | `#D8DFFF` | `#2A2F66` | new `--soft` |
| Question surface | `#FFEBDC` | `#4A2F2B` | new `--ask` |
| Question mark, badge | `#FF9147` with `#15183D` text | same | new `--ask-strong`, `--on-ask-strong` |
| Added / removed | `#DDF3E6` / `#FBE1DF` | `#174440` / `#4B2340` | `--diff-*` |

Measured departures from the drawing:

- Focus ring: `#FF9147` on white is 2.2:1, below the 3:1 a focus mark needs. We use the action colour (6.8:1 light, 7.1:1 dark).
- Input borders: `#DBE0F7` on white is 1.3:1. Fields use `#7C83B8` (3.6:1) and `#6E76BC` (4.1:1).
- The first answer button is dark navy in both themes; on the dark question surface that is 1.4:1. In dark it is inverted.
- Running is a green dot, not the drawing's filled blue card: the owner asked for the familiar dot (#826). State is still never colour alone: the dot, the outlined, the orange and the crossed card differ in shape, and the line next to them says it.

Type: Funnel Display for headings and Funnel Sans for text (both OFL, bundled with the app),
JetBrains Mono as now. Text 16 px in conversation and forms, 14–15 px in lists. Radii 10, 12, 16,
20. Controls 40 px with a mouse and 44 px on coarse pointers. The theme default stays *System*.

## Phases

1. Tokens, fonts, shell, sidebar, account menu.
2. Inbox.
3. Session: bottom bar, side panes, composer, model picker, collapsed work steps ("Worked for 4 min", from message times; "3 steps" when a transcript has none).
4. New task, Routines.
5. Connections.
6. Phone: chat first, bars that hide while reading, composer above the keyboard, question sheet. The session list was done with phases 1 and 2.

Phones keep working in every phase; phase 6 redesigns them. Each phase is proven on the real
backend and compared with its screen at 1440 and 390 px, light and dark.

## Rejected

- **A second frontend behind a switch.** Two shells mean every fix twice, and the branch with its pre-release already gives the owner a way to try it.
- **New token names throughout.** It would touch every component in phase 1 and conflict with each merge of `main`.
- **Showing the drawn progress and guard rails as they are.** They would look like guarantees. Someone relying on "asks before it spends money" would learn otherwise from a bill.

## Decided

1. *Browser work as a routine* stays unavailable, with the reason next to it, until scheduled runs
   can have a browser (a backend issue of its own).
2. Effort is not in the first pre-release. It follows per CLI, each with its proof.
3. *Finished since yesterday* shows title, project, finish time and *Open*. No new backend field.
4. The inbox counts only what blocks an agent. Failed sessions and "Your turn" keep a clear,
   findable place of their own.

## Before the merge to main

- [x] `feat/ui-redesign` is out of the `pull_request` branches in `.github/workflows/test.yml` and `codeql.yml`.
- [x] Website documentation for every changed page: a pull request in the website repository, merged with the release.
- [ ] The interface used once on a real iPhone and a real Android phone. The proofs ran in Chromium with touch events and a shortened page for the keyboard; Safari was not tested.
- [x] Browser proof scripts that use the old form or old labels: brought up to date, or listed with the release they belong to in `tests/README.md`.
