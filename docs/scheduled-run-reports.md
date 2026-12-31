# Reports of a scheduled run (#974)

A scheduled session has one record and one callback token for all its runs. A final report of run A that
was still being handled when run B had started set the finished status, cleared B's question and queued
the completion message. Reproduced with two hubs on one PostgreSQL (`RunReportTests`).

## Rules

- The pod names its run: `AGENTHUB_RUN_UID` is the UID of its Job, from the pod's label through the
  downward API, and goes along as `X-Agent-Run`. It is no credential.
- The session records its current run: `run_uid`, the creation time of the Job and whether it ended.
  `RunReports` alone writes these columns; an edit of the session never carries an old copy along.
- Status, question, interruption and completion message of a report are one transaction. Its first
  statement changes the session only if it still belongs to that run and the run has not ended. No row
  changed means no effect at all, no notification either.
- A run the hub has not heard of becomes the current one if it is live. It takes the place of exactly
  the run that was recorded before the cluster was asked, so one looked up earlier cannot replace one
  admitted since, even with Jobs from the same second.
- Live means: owned by the session's CronJob, unfinished and not being deleted. While the CronJob lists
  a run, that is the current one, whatever is recorded and however old it is. A Job started by hand is
  owned by the CronJob but never listed. Its reports count as long as no listed run is live, which is
  asked for each of them; of two started by hand the newer one counts.
- **Unknown is not gone.** If more than one run is live, or the cluster does not answer, the hub answers
  503 and concludes nothing. A recorded run that the CronJob listed needs no cluster.
- The pod repeats a report that got no answer or 502 to 504, with one deadline of 60 seconds for all
  attempts and at most 10 seconds each. Then it exits. A repeated report has no second effect. So if the
  hub ends between storing the end and sending the notification, that notification is lost, as before.
- A report without a run comes from an older image, or from a routine whose template is older than this
  change. As long as the session never recorded a run it counts as before. After that it counts for the
  one run that is live, and only if it came from the address of that run's pod.
- A report that is not applied leaves one log line with the session and a fixed reason.
- Questions and starting turns follow the same rule. The mark "waiting for you" is written only on the
  current run; the other ones are checked before they are applied, which leaves a gap of one request.

Two runs of an older image in a row are not told apart, as before. While hubs are being replaced, an old
one still writes without this check. Usage, transcripts and files are not covered. Sessions of other
modes behave as before.

## Rejected

- **Checking first and writing afterwards.** The next run can begin in between, which is this bug.
- **A lock held while a report is handled.** Losing its database connection would lose the guarantee
  halfway, and the next run's first report would wait for chat platforms.
- **A token per run.** The template is the same for every run, so handing out the token needs the same
  look at the cluster first.
- **Clearing the recorded run when a routine is set back to an older image.** Every way to change the
  image would have to remember it.
- **Taking a report without a run once the recorded run is over, or for whichever run is live.** A late
  failure of an old run then replaced the success of a newer one, or ended the one that just began.
- **Reading from the pod template whether a routine uses an older image.** The hub sets the variable for
  every image; whether the image sends it on cannot be seen there.
