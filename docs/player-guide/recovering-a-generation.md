# Recover a generation

Story generation is a durable server job. Closing or refreshing the player does not make the browser authoritative and does not automatically discard the job.

## Refresh or reconnect

Reload the page, or open the story again from **Home**. It reconnects to the pending generation and resumes progress. If the page shows **Story generation in progress** instead, select **Resume monitoring**.

## Recoverable provider output

When a provider stops at an output limit or returns incomplete structured
output, the worker preserves a recoverable job. For Story Direction, a valid
narration with invalid or duplicate choices can use the bounded automatic repair
allowance. If the response still needs choice repair after that allowance is
used, it becomes pending and waits for you to select **Try again**.
That retry makes one choices-only request; a lease reclaim does not make an
extra provider request. Private assessment and random resolution remain stable
for Action recovery.

Continue to watch the current job rather than submitting the action again.
The pending turn retains its frozen Action or Story Direction policy, including
the saved prompt identity. Recovery, retry, reclaim, and replacement do not
reclassify or convert it.

## The point-of-view character is no longer available

A turn stops if its character is removed, merged or made unavailable while it is
waiting or being written. It cannot be retried. Select **Discard and choose
again**. Your direction returns to the text box, and you can choose another
character.

## Review a saved candidate

Some complete candidates pause because continuity evidence conflicts or is unavailable, or because a requested scene is not fully covered. The story then says **This turn needs your review** and shows the findings, a preview of the saved turn and the available actions. For a final continuity decision, **Keep this turn** accepts only that exact eligible candidate and makes no text-provider request. For a main scene-coverage decision, Keep preserves that exact main fiction as the prefix, then normal final assembly and any later required gate continue. **Continue with retry** authorizes one bounded repair. If that repair fails, the original eligible candidate is shown again with Keep still available. A refresh, reconnect, or worker restart preserves the pending decision.

Keep is unavailable for incomplete output, invalid structure or choices, mechanics leakage, invalid authority or fact references, required event coverage, and replacement-target failures. Those cases require their specific recovery action and never turn an incomplete preview into an accepted turn.

## Operator rollout and rollback

For a rollout, stop intake and old workers, let active jobs finish or resolve their pending reviews with compatible code, then deploy the compatible API, worker, and web interface before resuming intake. Older recoverable jobs with no review checkpoint retain their existing recovery behavior; operators must not fabricate a keepable candidate from a partial preview.

For rollback, stop intake and workers first, resolve pending or queued review jobs with compatible code, and only then return old workers to service. Keep accepted turns and private audit records in place. This change has no destructive down migration; deployment remains an operator action.

## A turn that was not finished

The panel **This turn was not finished** says what happened, as far as it is
known, and what to do next.

- **Try again** continues the same attempt. It is offered only when that can
  help, for example after the provider was busy.
- **Discard this attempt** gives the turn up and brings your text back. An
  attempt keeps the settings it began with, so when a setting is the cause,
  change it, discard the attempt, then start the turn again. The panel names the
  setting and links to it.

**Technical details** holds the attempt ID, the recorded failure and, when there
is one, the correlation ID. Give these to whoever runs the server.

## A turn that did not start

When the server refuses a turn, the reason appears above the button that sent
it, and your text stays where it is. Nothing is kept for sending later.

When the connection is lost, the page asks the server whether it has the turn,
and follows it if it does. Otherwise the message says that it is not known
whether the turn began. Send the same text again, or reload the
page. The server recognizes the turn, so it is not written twice. Opening a
story never sends anything by itself.

If you send different text and the first text had arrived after all, the server
keeps the first one and the page says so.

A failed or incomplete turn cannot mutate accepted turns, campaign state, or Chronicle memory.
