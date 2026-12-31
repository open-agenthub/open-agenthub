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
- A run the hub has not heard of becomes the current one if it is the session's one live run and its
  Job is newer than the recorded one. The CronJob has to list the Job: a Job made by hand is owned by
  the CronJob too, and its reports change nothing.
- If the cluster does not answer, such a first report gets 503 and the pod repeats it for up to a
  minute. A run that is already recorded needs no cluster.
- A report without a run comes from an older image, or from a routine whose template is older than this
  change. It counts as before, unless a recorded run is still live. The hub asks for that only when
  the recorded run has not reported its end, for example because it was killed before the image was set
  back.
- Questions and starting turns follow the same rule. The mark "waiting for you" is written only on the
  current run; the other ones are checked before they are applied, which leaves a gap of one request.

Usage, transcripts and files are not covered. Sessions of other modes behave as before.

## Rejected

- **Checking first and writing afterwards.** The next run can begin in between, which is this bug.
- **A lock held while a report is handled.** Losing its database connection would lose the guarantee
  halfway, and the next run's first report would wait for chat platforms.
- **A token per run.** The template is the same for every run, so handing out the token needs the same
  look at the cluster first.
- **Clearing the recorded run when a routine is set back to an older image.** Every way to change the
  image would have to remember it.
