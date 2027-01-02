# Reports of a scheduled run (#974)

A scheduled session has one record and one callback token for all its runs. A final report of run A that
was still being handled when run B had started set the finished status, cleared B's question and queued
the completion message. Reproduced with two hubs on one PostgreSQL (`RunReportTests`).

## Rules

The pod names its run: `AGENTHUB_RUN_UID` is the UID of its Job, from the pod's label through the
downward API, and goes along as `X-Agent-Run`. It is no credential. The session records its current run
(`run_uid`) and whether that has ended. Only `RunReports` writes the two columns.

Status, question, interruption and completion message of a report are one transaction. Its first
statement changes the session only if the recorded run is still the one the decision was made for. No
row changed means no effect at all, no notification either.

| Report | What happens |
|---|---|
| Of the recorded run | Applied until it has ended, without asking the cluster. |
| Of the run the CronJob lists | That run is recorded, then as above. |
| While another run is listed | Dropped. |
| Two runs listed, or a Job that is not listed yet | 503, nothing changes. |
| Of a run started by hand, none listed | Applied, but the run is never recorded. Of several at once the last report counts, as before. |
| Without a run, none ever recorded | Applied as before. |
| Without a run, while the recorded run is live | Dropped. |
| Without a run, the recorded one has ended or is not the listed one any more | Applied, without changing which run is recorded. The routine may have gone back to an older image. |
| The cluster has to be asked and does not answer | 503, nothing changes. |

A Job counts as listed only while it is unfinished and belongs to the CronJob by UID. One started with
`kubectl create job --from=cronjob/...` has the annotation `cronjob.kubernetes.io/instantiate: manual`.
Jobs are found by the session's label, which they get from the pod template. That works only as long as
the Job template sets no labels of its own.

**The first request of a run records it, and in the same transaction forgets what the chat still knows of the run
before** (#1146). Which request is first does not matter: the session agent sends "Running" and the state of its
question at once. If another one has recorded the same run while the cluster was asked, the request goes on as usual. The
503 stays for a run that was really overtaken. A run that is never recorded, one started by hand or without an ID,
still does this with its "Running".

**A message of the previous run that still waits is sent all the same** (#1150). Messages wait about three seconds. If
the next run begins meanwhile, the message moves to `chat_earlier_results` in the same transaction, keeps its time and
is taken before the new run's own. The order in which the two arrive is not guaranteed: with several hubs one can still
be sending the first while another takes the second.

The pod repeats a report that got no answer or 502 to 504, with one deadline of 60 seconds for all
attempts and at most 10 seconds each. Then it exits. Once it reports its end, it repeats no "Running" any
more, and one still under way is waited for: a run started by hand is not recorded, so the hub could not
tell that it came too late. A repeated end changes nothing and notifies nobody;
if the hub ends between storing it and sending the notification, that notification is lost, as before.
A report that is not applied leaves one log line with the session and a fixed reason.

A run that was blocked in its browser (#975, [`scheduled-browser.md`](scheduled-browser.md)) ends as failed even if
the pod reports success. The report is answered with 200 and `{"status":"Failed"}` instead of 204, each time it is sent, and
the pod exits with an error. If the block was stored after the completion messages were written, the answer is 503 and nothing
changes: the repeated report then finds it.

Questions and starting turns follow the same rules. The mark "waiting for you" is written only for the
run it was decided for; the others are checked just before, which leaves a gap of one request.

## Routines that exist already

A routine's CronJob keeps the pod template of the version that made it. Only its image, task and secrets
were changed later, so an older routine would never have named its run. The runtime update
(*Update now*, or `agent.autoUpdateRuntimeImages`) therefore adds the variables the template lacks, in the same
optimistic patch as the image, and also when the image is already the wanted one. What the template has
is not touched, and a run in progress keeps its own copy. *Update now* is offered only for an outdated image.
The rare routine that has the wanted image but lacks a variable gets it from the automatic update, for the instance
or for that routine (*Edit*, *Automatic runtime image updates*), or from `POST /api/sessions/{id}/update-runtime`.
`ScheduledTemplateUpdate` holds the list for
new and old templates, so that a variable added there reaches both.

It goes with the image because the image reads it: before the update the routine has the old
runtime, which names no run whatever the template says.

Proven on a real API server with routines made by the 1.40.0 code (`tests/ScheduledTemplateUpdateProof`).

## Limits

- A routine whose runtime is not updated behaves as before. So does one with an image of its own: the hub
  does not change its template. Recreating it adds the variable, and so does switching its browser.

- Two runs that name none are not told apart, as before.
- A late report of an older image can still replace the status of a newer run, if it is held until that
  run has begun and ended. This needs a routine whose image was changed just before.
- While hubs are being replaced, an old one still writes without this check. It can also record a run without
  forgetting the message of the run before, so that of a very short run can still get lost (#1146), and it drops a
  message that still waits when it begins the next run (#1150), until all hubs are new.
- Usage, transcripts and files are not covered. Sessions of other modes behave as before.

## Rejected

- **Keeping the row of a message that still waits.** Once it is sent the row counts as answered, and the message of the new
  run is dropped as a repeat: #1146 again. Joining both texts in one row puts two runs into one message.
- **Sending it at once when the next run begins.** The request would then wait for the chat platform, and the hub that
  stops in between loses the message.
- **Leaving the chat to "Running" alone.** It got 503 when another first request was faster, and was repeated five seconds
  later. A run that had ended by then met the sent message of the run before, and its own was dropped as a repeat.
- **Checking first and writing afterwards.** The next run can begin in between, which is this bug.
- **A lock held while a report is handled.** Losing its database connection would lose the guarantee
  halfway, and the next run's first report would wait for chat platforms.
- **A token per run.** The template is the same for every run, so handing out the token needs the same
  look at the cluster first.
- **Placing a report without a run by its sender's address.** The next run's pod can have the same one.
- **Taking a report without a run only with proof that the routine went back to an older image.** The hub
  sets the variable for every image, so the template does not show it, and the end of such runs was
  never recorded again. That is worse than the rare late report above.
- **Forgetting the recorded run when the image changes.** A run that is going at that moment is recorded
  again with its next report, and then the older image's reports are dropped after all.
- **Writing the whole template anew from the record.** The record does not hold everything the template was
  made from, and the settings of today would replace those the routine was saved with.
- **Adding the variable to every routine when the hub starts.** It would change templates of owners who have
  not asked for an update, for images that do not read it.
- **Ordering runs by the creation time of their Jobs.** It has whole seconds, and the CronJob's list
  already says which run is the current one.
