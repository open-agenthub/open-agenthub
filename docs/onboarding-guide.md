# The getting-started guide (#692)

A first-time user — often not a developer — used to land on an empty Home that said "Give an
agent a task" and nothing about what that could mean, how to sign in to Claude or Codex, or how
agents become a team. The guide fills that gap. This file records how it decides when to appear,
where it keeps its progress, what it starts on its own and why.

## Paths by outcome, not by persona

The first screen asks "What would you like to get done first?" with three outcomes: *Build or
improve something*, *Get recurring web research done*, *Set up a personal work assistant*. Each
path ends in **one** task with guard rails written into it ("ask me before you change
anything", "do not sign in anywhere or buy anything", "get my decision before you contact anyone").

- *Rejected: a feature tour* (sessions, projects, secrets, MCP …). It explains the product in the
  product's own words, which is exactly what a newcomer does not have yet; a first result does more.
- *Rejected: naming the assistant path after a provider* ("your Claude/ChatGPT around the clock").
  It reads as a hosted service or a ChatGPT integration. The guide says the agents run on *this*
  server with the person's own provider account, and that a ChatGPT plan signs in the Codex agent,
  not the ChatGPT app. "Even when your laptop is closed" is the goal, not an availability promise.

"Edit this task" opens New session with the task (and, from the schedule step, the Scheduled mode)
filled in; cancelling it returns to the guide at the same step, and starting it marks the path
**Done** on the first screen — merely looking at a path marks it **Viewed**. The browser and
assistant paths have a "Make it regular" step with a scheduled version of the task and the note
that every run uses the person's account.

All visible text lives in `frontend/src/lib/onboarding.js`, so a wording change is one edit.

## When it opens by itself

Only on Home, and only for a user with **no stored guide state and no session of their own**.
Shared sessions do not count: someone invited into a colleague's session is still new.
Opening by itself is stored at once, so it is the first page once and Home afterwards.

- *Rejected: store it only when a path or "Skip guide" is chosen.* Whoever went to the Inbox without
  either got the guide again on every visit.

- *Rejected: open for everybody once after the upgrade.* People who use AgentHub every day would
  be greeted by a tutorial on their next visit.
- A direct link (a session, a settings page) is never replaced by the guide; it opens from Home only.
- An error while reading the state is not a first visit: the guide stays closed rather than
  opening on a guess during an outage.

Every screen has "Skip guide" and Back. Escape closes an open demo confirmation first and skips the
guide only from the first screen: deeper in, a stray Escape would throw away the step the person is on.

It is reachable again from the sidebar ("Getting started", `?` on the collapsed rail), from
Settings → Interface, and at `/getting-started`, which the website can link to.

## Progress is stored per user on the server

`GET/PUT /api/me/onboarding`, one row per user in `user_onboarding`, removed by the account purge.
`GET` answers 204 for a user who was never shown the guide; that is how "new" is told from
"dismissed", which an empty default object would erase.

- *Rejected: localStorage only.* The same person uses a phone and a desktop — the assistant path
  is about answering from the phone. A browser-local flag would show the guide again on every
  device and after clearing site data, and the guide could not find its own demo sessions there.
- The row is written by the browser, so `OnboardingState.Validate` bounds it: a known path, at
  most 32 step names and 8 session ids, each a short token. It cannot become free storage.
- An older backend without the endpoint (404/405 during a rolling upgrade) makes the frontend
  keep the state in localStorage instead, so the guide neither breaks nor nags.

The rig run found that the first validator refused the `path:step` names the frontend writes, and
the frontend swallowed the 400 — progress silently stayed in the browser. A frontend test now
checks every step name against the backend's shape.

## Demo sessions: started only on request, and they clean up after themselves

Two demos exist: *Demo · Browser* (opens example.com and describes it) and *Demo · Assistant*
(introduces itself and asks one question with `decision_request`, which shows in Needs you).

- Nothing is started by opening the guide. "Start the demo" first opens a confirmation (focused,
  Escape or Cancel closes it and returns focus) that names what it runs on and how it is billed.
- **Which account.** The confirmation lists every stored login and API key of the allowed agents
  (Claude, Codex) — "plan" or "pay per use" — and the chosen one is sent as `credentialId`/`authMode`.
  With nothing stored it lists the allowed agents to sign in to inside the demo, so the sign-in is
  shown in its real place. *Rejected: a silent fallback to Claude.* On a Codex-only instance, or
  for someone who only has a ChatGPT plan, it started a session the person could not use.
- **Auto-approve.** The confirmation has "Let the demo act without asking", preset to the
  instance's session default (#607). The demos are otherwise ordinary Interactive sessions, so
  limits, budgets and allowed agents apply unchanged. *Rejected: forcing it off* — the demo would
  behave differently from the first real session the person starts after it; *rejected: no
  choice* — whether newcomers should see an agent act unasked is an open owner decision, so it is
  a visible switch rather than a hidden one.
- **Only where it can work.** `/api/config` reports `browserEnabled`; without the browser runtime the
  browser step explains what the demo would show instead of starting a session whose browser pane
  never appears.
- **The real state, not "started".** The guide and the bar over the demo session read the session's
  phase and its browser's phase: starting (about 30 seconds), opening its browser, browser open in
  the Browser pane, or failed with its reason. The bar also explains the "Auto-approve on" chip.
- **The assistant loop closes.** When the demo's question appears in Needs you, the bar points
  there; once it is gone again, the bar says "your agent asked, you decided" and continues the guide
  at the next step. The bar belongs to that demo session (and Home for the assistant demo) only, and
  is dropped on any other navigation.
- Each demo is created with `autoDeleteAfterSeconds: 7200` from its last activity (the existing
  expiry, docs/session-expiry.md), so a demo walked away from disappears. The last screen also has
  "Remove demo sessions", which deletes the ones the guide recorded and that still exist.
- *Rejected: a recorded or simulated demo.* It would show a browser and an inbox that are not the
  person's, and it would not prove that their account and their instance work.
- *Rejected: a scheduled demo for the assistant path.* A schedule keeps spending after the guide
  is closed; the schedule step explains it instead.

## Teams: one small example with a lead, one larger illustration

The last screen says to start with one agent and shows a team as an option: a lead with a research
agent and a reviewer, for one purpose (a product decision), marked as example roles. A larger chart
(lead → team leads → workers) is behind "Show how far it can go" and marked "example, not a promise".
Both are a real component (`TeamChart.vue`, nested lists), not an image: it follows the theme,
reads out as a hierarchy, and turns into an indented list at phone width.

Only the small team has a prompt, in plain language without tool names ("ask me", "start a
helper", "message me", "delete the helpers") — the agent knows its tools, the reader should not
have to. It makes the lead ask for the criteria and how many helpers it may start (none, one or
two; one helper combines research and review), gives the helpers auto-delete, and forbids
outreach, purchases and publishing. The screen puts what to do and what it costs above the Copy
button; the full text is behind "Show the full instructions". A team of ten costs real money; the larger chart says to grow step by step.

Sharing a project with colleagues is labelled Enterprise; the guide states that sessions in a
project are not shared with other people automatically, so nobody assumes their work is visible.

## Roles and editions

No step needs an admin. Where something depends on the operator, the guide says so instead of
sending a normal user into an admin page: no git service configured (a personal access token under
Credentials instead), no chat relay enabled (the administrator can enable Telegram or Slack),
agents the allowlist excludes are not offered.

## Follow-up (#700): ready-made tasks, a glossary, and where the answer is

**Ready-made tasks by job.** The first screen has four tasks below the paths — Office (a short
briefing from pages the person follows), Sales (possible customers with public sources), Research
(a question answered with sources), Personal (watch a price). Each is titled by its outcome, says
what comes back, and ends in what the agent must not do. "Give an agent this task" opens New
session with it; starting it records `template:<job>`, which the card shows as *Started*.

- *Rejected: a fifth path.* A path is a sequence of screens the backend validates by name; a
  ready-made task is one click to New session and needs no screens of its own.
- *Rejected: tasks that need a connected mailbox or calendar.* Most instances have none, and a
  first task that cannot work is worse than none. All four work on public pages.

**"Every weekday at 8:00".** The toggle preselects Scheduled mode and a cron in New session, where
the person can edit the expression and browser time zone. The guide keeps local hours and
weekdays intact. Converting once to UTC caused seasonal drift, as explained in
[the schedule decision](session-schedule.md).

The note under the toggle says what the code does, checked against `InternalController`: a
scheduled run approves its own tools only when *Auto approve* is on; with it off, a tool its
policy does not cover becomes a permission request that waits under Needs you until the hook's
window ends (Claude: about 29 minutes) and is then not run. The guide shows the instance's default
instead of promising either, and says that the task's rules ("do not buy anything") are
instructions, not a technical restriction. *Rejected: "a scheduled run does not ask"* — true only
with Auto approve on. The cost of a run is stated above the toggles, before anything is switched on.

**Glossary.** *Agent*, *session*, *project* and *Needs you* are toggletips (`GlossaryTerm.vue`) on
their first appearance **per screen**: Back, a resumed step and `/getting-started` all enter the
guide in the middle, so "first in the guide" could not be known. A button that opens on click or
tap, on mouse hover, closes on Escape, a click elsewhere or leaving with the mouse; the text sits in
a `role="status"` region so it is announced. Escape is captured on the document while one is open,
because on the first screen the guide's own Escape skips the guide.
*Rejected: a `title` tooltip* — it shows neither on touch nor on keyboard focus. On a phone the
word's padding grows to 44 px without changing the line height.

**Where to find my answer tomorrow.** The first screen and "Make it regular" say where a result is
the next day: Home, under "What your agents are up to", by the task's title; a question is at the
top under Needs you. "Open Home" goes there with the bar back to the guide.

**Suggested path and an example result.** The work assistant is first and marked *Suggested*: it
needs neither code nor the browser runtime, so it is the one path that works everywhere. Its first
task shows one finished row of the comparison (marked *example*, `example.com` as the source), so
"a table with cost, fit and sources" is something one can picture; on a phone the row turns into
labelled lines.

### Review fixes (#707)

- **The hand-off ends with the form.** Cancel, Back or any other way out of New session drops the
  guide's task, title, mode, schedule and the "started" attribution; only the guide position is
  kept. Before, the next "+ Give an agent a task" opened prefilled and Scheduled, and starting it
  marked the guide card *Started*.
- **Placeholders.** The card's button is "Edit this task"; New session puts the cursor on the first
  `[placeholder]`, lists the ones left, refuses a schedule with any left (it would run on
  "[product]" every time) and asks once for an interactive task, where the agent can still ask.
  Only for tasks the guide handed over: a typed `[x]` is nobody's business.
- **Readiness of the chosen source, not "any key".** An Autonomous or Scheduled session whose
  billing source has no stored login or key is refused in New session before the request (the
  backend would fail it at once: `AgentPodSpecFactory.MissingCredentialDiagnostic` reads only the
  owner's own credentials), naming a saved source that would work. Interactive is never refused: the sign-in happens in the session.
- **Billing follows what is stored, until the person chooses.** New task selects the API key when a key for
  the agent is stored and no login is. Starting on "Subscription" regardless sent people who had stored
  their key into a sign-in they did not need. A stored login always wins, also at its limit, because a key
  costs money for each use; the page says "charged per use" next to Start. A billing the person picked
  stays, also when they change the agent. Duplicate keeps the billing of the original.
- **One cadence everywhere.** "Make it regular" hands over the cadence its advice and task text name
  (browser: every Monday; assistant: weekdays), 8:00 local, with the same note as the templates.
- **Reading order of the schedule note:** your own time first ("Runs on weekdays at 8:00 your time
  (9:00 after the clocks change)"), the UTC schedule underneath, then cost, the instance's Auto
  approve default (shown as "…" until it has loaded, never a guessed "off") and the manual trial;
  the approval exceptions under *Details*.
- **Glossary cards** close when the focus moves on and open above the word when that covers fewer
  controls than below. **Touch targets** in New session are 44 px on a phone, agent card included;
  `tests/OnboardingProof/templates.cjs` now measures every form control and checks with
  `elementFromPoint` that nothing covers one (scroll-clipped controls under the sticky bars do not
  count; another glossary word under an open card does not count either).
