# Typing a secret into the browser by its name

An agent that signs in to a website needs `browser_type`, which takes a text. The agent therefore had to
read a password and pass it on, so the value went to the model endpoint and into the CLI's own
transcript (#958). Now the agent names the secret, and the hub types it.

## Who does what

1. The owner stores a secret with the delivery **browser** and the websites it is for.
2. The agent calls `browser_type` with the element and the secret's name.
3. The hub checks that the session has this secret, reads the value and sends it with the allowed sites to
   the browser pod, under the lease of exactly that browser.
4. The browser supervisor finds the field in use ([browser-reliability.md](../browser-reliability.md)), checks
   site and field, and types, all in one step inside that document.
5. The agent hears that it was typed and where, or why not. No answer and no log line has the value.

The value is never in the agent's container. Rejected: reading it there and typing it from the browser
tool. It would stay out of the model's context, but any command the agent runs could still read it.

## The site

- A site is an exact https origin. A subdomain, another port or a look-alike name is another site.
  Rejected: wildcards and "the whole domain", because on shared hosts subdomains belong to other people.
- It is the origin of the document with the field, not of the page around it: a sign-in form in a frame
  belongs to the frame's site.
- http is refused, on the list or not, because others on the way could read the value.
- Only the browser can tell the site, so the check is there. Rejected: comparing the address the agent or the
  tab reports, which can differ from the document with the field.
- Only the owner sets or changes sites, in the web app. The secret is bound to them, not the session, so a
  revoked site counts for every session at once.

## The field

- Password fields always. Text fields, such as one for a user name or token, only if the owner allows it for
  this secret, because pages show what is in them.
- Never `contenteditable`, file, date or other fields.
- Typing by name requires at least eight Unicode code points on one line. Short
  values can still be saved. Use strong passwords because an allowed site
  can repeat input on its page. Refuse a field that would truncate the value.
- Afterwards the field must hold exactly the value. If not, the answer is `browser_secret_unconfirmed`.

## Asking for one

`secret_request` with the delivery `browser` needs the website. The hub reduces it to its exact origin, with
other alphabets as punycode, and shows that to the person in the chat message and the web app.

- The owner stores a new secret or uses a stored one. A stored one that is not allowed on this website is
  refused until the owner adds the site: adding it silently would widen a secret through one click.
- A Collaborator can confirm exactly the website asked for, for a value they enter themselves. They can
  neither choose another one nor change a stored secret.
- The owner can still answer with a variable or a file.

- The web app warns when the address contains punycode or looks like one the secret is allowed on, and shows both.
  It is only a hint; the comparison that counts is the exact one in the browser.
- A routine asks nobody: it uses the websites allowed before it ran. A request nobody answers ends as
  "not provided".

## What the person sees

The area with the button says itself what the button allows: the name, the exact website and which sessions get it. On a
phone the choices above it scroll out of sight, and a button that allows something nobody can see is no consent. With very
large text on a small screen this area is taller than the card; it then scrolls with the button instead of staying fixed.

The conversation has a line "Typed <name> on <site>" outside the folded steps, also in a routine's history. It
comes from the browser tool's complete confirmation in the transcript, so it needs no second record.
The timeline pairs calls and results by their provider ID because parallel tools can finish out of order.
For older transcripts without IDs, only a single call immediately followed by its result qualifies.
Searching the entire group would also count text quoted by a different tool.

Rejected as the
only record: an agent could call the hub without the tool, and its transcript would not show that. The hub
therefore also logs the secret's ID and outcome. The site stays in the user-facing result.

## What the agent sees

The supervisor prepares titles, addresses, dialog text, visible text and element
names. Each remembered value belongs to the allowed origins for that write.
All tabs at those origins use it. Comparing a whole browser ignores the
document boundary, and limiting it to a single tab misses a second tab on
the same site. Snapshots read the main document and check its loader before
and after the read. A dialog uses its initiating frame's security origin. If
that frame is unknown, the dialog text stays unavailable.

Before comparing a field, keep only the output length plus room for the
longest encoded value crossing the cut. This covers the boundary without
searching the rest of the page. The supervisor remembers values in memory for the life
of the browser, including earlier values after an edit or deletion. It recognizes
literal text, common URL, form, HTML and JSON spellings, case changes and collapsed
spaces. For a transformed match it can hide the entire field. Normalized offsets
do not necessarily correspond to the same part of the original text.

The tool negotiates support before named typing. After negotiation, a missing
page route stops the read. Repeating the operation through a different protocol
would lose the browser's page preparation. The hub accepts only page actions.
Returning raw text to the session for a second formatting request would put
page contents in the wrong process.

The supervisor marks the field before typing, and screenshots cover it, because many sites have a button that shows the
password. Rejected: masking on the agent's side, which would need the value there.

## Values the page shows in a picture

A page can repeat what was typed ("You entered ..."). `page-picture.mjs` in the supervisor covers that too (#1027).
There is one place that takes a picture of a page, `browser_screenshot`, for the view and for the whole page. Nothing
else keeps pictures: not a download, a failed call or a file that is shown. The person's live view shows the page as it
is, with the cover for the moment of the picture, as the field had before.

1. Chromium hands over a layout snapshot of every frame: the text that is laid out, also in closed shadow roots and
   generated content, and what fields, lists, placeholders and alternative texts show.
2. The supervisor looks for every value typed or restored in this browser, in every frame, with the comparison used for
   text. A value on a site it was not typed for is worse, not better. Text split over several elements counts, with or
   without spaces between them.
3. An isolated part of the page puts a transparent sheet on the top layer, with grey boxes over the elements found. In an
   element higher than 120 pixels only the lines with the value are covered, because a picture that is one grey area
   helps nobody. On 25 pages of our guides a covered element of up to 120 pixels is at most 12% of the view, on a
   desktop and on a phone.
4. After the picture Chromium is asked again. If a value is there that was not covered, or is somewhere else, there is no
   picture. The agent gets `browser_picture_unchecked`, which says what to do instead. The same happens with more than
   200 places in a frame, or when a search takes longer than five seconds. The error and the log name neither a value
   nor a place.

A page must not learn whether something was found. It could write down guesses, and a cover would tell it which one is a
value that was typed on another site. So once a secret was typed, **every** document gets the sheet for every picture,
with or without boxes. The boxes cannot be reached from the page, and the sheet has the size of the document in both
cases. Whether there is a picture is decided after all sheets are gone. Only a frame that came, went or navigated, or a
secret typed meanwhile, leads to another attempt, at most three, never something that was found. A test watches with
the observers and events a page has and expects the same records with and without the value. The page does see that a
picture is taken. What remains is the time that drawing the boxes takes, which is not measured.

If no secret was typed, nothing is searched and there is no sheet. With one, a page of 20,000 elements took about 0.45
instead of 0.05 seconds, and one of 10 million letters about 1.7 seconds.

Chromium keeps an isolated world as long as the frame, even over a navigation. With a new one for every picture the
process of a page with one frame grew by 0.44 MB each time. So a picture takes the lowest free world, and 500 pictures of an open page leave its memory as it was
after the first hundred. Only pictures taken at the same time need more than one.

- *Rejected: comparing inside the page.* The page can replace the functions that compare, and a frame of another site
  would learn the value.
- *Rejected: the overlay of the debugging protocol.* The page could not see it, but it is not in the picture either.
- *Rejected: a picture without the check when it fails.* It looks like a safe one.
- *Rejected: painting over the finished picture.* Places would have to be converted from every frame, with its
  scrolling, zoom and transformations. Boxes in the frame itself need none of that, and are measured against the text
  afterwards.

## Browser access

The supervisor launches Chromium with a fresh profile and keeps the browser
lease token out of the child environment. The launcher passes only a derived
viewer token to the two display processes. Giving them the lease itself
would give a viewer process credentials for more than display access.
Each launch has its own home, configuration, data, cache, runtime and
temporary directories under the disposable profile root. A separate
Chromium user data directory alone would still share application settings.
Managed certificates and system fonts remain available outside the profile.
Chromium listens on loopback.
The supervisor opens the compatibility port only after the hub confirms that
this session has neither a browser grant nor a recorded use. A routine gets
the access mode without stored values or cookie access.

The first named request after a later grant closes the listener and existing
connections. The supervisor restarts Chromium with cookies only, then asks
the agent to reopen the page. Closing only the listener would keep existing
connections and site state. Keeping the old tabs would also retain that state.
Deleting cookies would require another sign-in and often a second factor.

An empty directory in the browser pod records the mode across process
restarts. The hub checks the grant, waits for the supervisor to confirm
preparation, then retrieves the current value for a fresh request. A restart
ends the first request with this message.

> The browser restarted. Open tabs, unsaved input and sign-ins not kept in cookies were lost. Direct browser access (9222) is now off. Open the page again.

## Decision replies

The hub identifies repeat requests with a keyed digest of the original
question and options. When the owner has a browser secret, the hub returns
the chosen index regardless of the label. The requesting tool keeps its own
labels. If it restarts, the index still identifies the choice. Storing another
copy of the original labels would duplicate the text kept for people.

## Restart

Keep sign-in cookies so pausing a session does not force another interactive sign-in.
The hub records only session, owner and secret IDs before requesting a write.
The same database statement checks the current owner. An existing entry
counts as success only while the matching session still exists.
Recording after a successful response would miss a write whose response was lost. Session
deletion, transfer and secret deletion clear the corresponding records. Persisting
values or their hashes would create another store of sensitive data.

Before restoring cookies the supervisor requests the current values for those IDs
using its browser lease token. The hub checks current access again. A session token
cannot authorize this request. A failed read leaves the browser open for the viewer,
but page tools and dialogs wait for a successful retry. Scheduled runs have no saved
cookies and start with an empty set.

If a secret changed or was deleted while the browser was stopped, a page still
showing its old value can display it without masking after restart.

## Storage

Browser secrets have an index of their own (`browser-index`) in the owner's store. A hub from before this
drops index entries with a delivery it does not know whenever it writes the index, so after a rollback the
next change of any secret would have deleted them.

A session gets no copy. The hub reads the store for each request, so a revoked secret, or a changed value or
site, counts from the next request on. The session's messages are masked with these values as well.

## What this does not protect from

- A site can put a value into a [download](browser-downloads.md) the agent can read. Text masking cannot protect file bytes.
- A picture can still contain a value that is drawn: in a canvas, an image, a video, a PDF or other plug-in content, or by
  letters a style sheet replaces or reorders. So can one in a spelling the comparison does not know. The web app says so.
- The agent can write a guess into a page and see from the grey box, or from masked text, that it is the value. It has to
  guess the whole value.
- A value that is there only for a moment while the picture is taken, and gone when the page is searched again, is not noticed.
- Only values typed by name are known. One that the person types in the browser pane is not, and is shown like any text.
- An allowed site can echo input and let the agent compare what is shown. Use
  a strong password. Text on other origins is outside the masking scope.
- A site the owner allows gets the value; that is the purpose.

## Second factors

Not included. Rejected for now: time-based codes from a stored seed. Password and second factor in the same
place would be one factor. The person enters the code in the browser pane.

## Pairing calls with their results

Parallel tool calls can finish out of order. The Workspace uses the provider's
call ID where available to associate a confirmation with its call. Sealed
history and provider handovers keep that ID in the optional Workspace data.
Putting it in the transcript row would change the bytes counted against
history limits during a rolling update. Older readers ignore the extra field
and older rows without an ID still use the adjacent result.
