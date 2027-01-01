# Looking around in the skill libraries

Settings → Skills was a list with a form. It did not say what the system already knows, who learned it, or what changed
(#1091). Two read-only routes serve the page for that; `SkillBrowser` is behind both.

- `GET /api/skills/libraries`: every library the person may read, with the number of skills and of those new or changed in
  the last seven days, and whether search by meaning is configured.
- `GET /api/skills/browse`: one page of skills from all libraries or one (`library`), searched (`q`), or those of a session
  (`session`, with `saved=true` only the ones it saved). `sort` is `recent` or `name`; `limit` is 50 and at most 100.
- `GET /api/skills/{id}/versions` has a new field `savedBy` beside the stored `createdBy`.

## Decisions

- **New routes, the old list stays.** `GET /api/skills` returns everything at once, and Settings and scripts with an API
  token read it. *Rejected: a limit on it*, which would silently cut off what they get.
- **Who saved a version is answered for the reader.** The stored value is a user name or `session:<id>`. A session's title
  can say what somebody is working on, so it is given only to those who may open that session; for everyone else, and for
  a session that is gone, it is "a session". A person is named when it is the reader or the owner of the skill, whom the
  share names already. The older field `createdBy` and the MCP tool `list_skill_versions` follow the same rule: the owner
  gets the stored value, others "session" or "another person" in its place.
- **A skill of one's own that is shared with everyone is in two libraries**, its own and the organisation's. *Rejected: only
  its own*: the organisation's library then looks empty to exactly the person who filled it. Totals count it once.
- **A deleted project keeps an entry, without a name.** Deleting a project leaves its skills where they were, so nobody
  would find them again otherwise.
- **The skills of a session are those the reader may read.** Somebody a session is shared with does not learn of its owner's
  other skills, not even by a number. Of somebody else's skill only the newest version counts as "saved by this session".
- **Sorted and cut in memory, by offset.** Names and descriptions of every readable skill are read for each request, as the
  old list and every search do. Who, why and the number of files are read for the page only. *Rejected: paging in SQL*: what
  a person may read comes from shares, groups and the license, and a second copy of that rule in a query could drift.
- **Search returns its 50 best hits**, not pages: past those, a ranking says little.
- **`searchByMeaning` says configured, not working.** A provider that fails leaves the search by words, as before.

## The page

`/skills` in the sidebar, with one line in the Files pane of a session that leads to the skills of that session.

- **A page, not a part of the files browser.** Both were built as pictures first. *Rejected: a tab in the Files pane*: it
  exists only inside a session, so somebody would have to open any session to see what all of them know; beside the chat it
  has half the room; and it put the skills of every project under the files of one session.
- **All libraries first.** People do not know where something was learned. Each row names its library, and one library is a
  filter.
- **Names read as words, with the real name on the same row.** The real name is what the agent and the settings use.
- **The search field promises what the hub can do.** "Describe what you need" only with search by meaning, otherwise "Search
  for words".
- **Text of a skill is foreign text.** It goes through the renderer of the transcripts, which escapes first; files that are
  not Markdown are shown as plain text.
- **The comparison is made in the browser**, from two versions the person may read anyway. Past four million pairs of lines
  the middle counts as replaced, and 1000 rows are drawn at a time: the largest skill would be tens of thousands.
- **Adding, editing, sharing and deleting stay in Settings → Skills** for now; the page leads there, and for
  an open skill right to its form. Restoring a version is
  here, because here one sees what it would change.
