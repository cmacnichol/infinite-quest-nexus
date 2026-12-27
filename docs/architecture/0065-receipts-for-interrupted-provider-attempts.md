# ADR 0065: A receipt for an interrupted provider attempt names what it covers

## Status

Accepted on 26 December 2026.

## Context

Nexus records each text request in `prepared_text_physical_attempts` before it sends it. An attempt that is still `reserved` or `dispatched` stops every activation of installation Settings, because the request may still be running with the old settings. This also stops **Apply saved settings and restart** and the move from Compose to a Swarm.

An operator can review such an attempt offline and record a receipt in `cancelled_dispatch_recoveries`. A rehearsal of the move on 26 December 2026 showed two faults:

1. **Receipts expired by accident.** A receipt held a hash of the whole row. Migrations `0140` and `0165` each added a column, which changed the hash of every older row. All nine receipts of the installation had stopped counting, although no attempt had changed. A new receipt was not possible either, because each attempt could have only one.
2. **Only attempts below a cancelled job could have a receipt.** Two tracking requests had been cut off when the process stopped. Their jobs were tried again and completed, so nothing could clear them.

### Why an attempt stays open

Only the claim that sent a request may complete its attempt. This rule keeps a late answer from changing newer work. It leaves an attempt open in three cases:

- **The process stops during a request.** After the restart, the job is claimed again. The new claim records its own attempt, and nothing goes back to the old one.
- **The player cancels a turn, or the claim ends, during a request.** The answer comes back to a claim that is not valid any more.
- **A check fails between the reservation and the request.** The attempt stays `reserved`, and nothing was sent.

## Decision

**A receipt names the columns that it covers.** The hash uses exactly these columns. A column that comes later does not matter, and a change in a covered column still makes the receipt worthless. So does removing or renaming a covered column.

**Receipts from before migration `0177` count again.** They do not name their columns. The table had three sets of columns while such receipts were written, and Nexus tries these three. The receipts themselves stay as they are.

**An attempt can have a receipt when its job is in a final state.** A state is final here when no worker takes the job by itself:

| Work | Final states |
| --- | --- |
| Story | `completed`, `failed`, `discarded`, `cancelled` |
| Character tracking | `complete`, `failed`, `cancelled` |
| World and character authoring | `applied`, `expired`, `failed`, `cancelled` |
| Picture prompts | `completed`, `fallback`, `failed`, `cancelled` |

This also holds for `reserved` attempts, which were never sent, and for jobs that were deleted with their campaign.

**A receipt holds only for the state that was reviewed.** Retry can start a failed job again, and a new scan can start a cancelled tracking job again. The receipt then stops counting, and the attempt blocks as before. When the job ends in another final state, the operator can add another receipt. When it ends in the reviewed state again, the old receipt counts again. This is safe, because a receipt is about one attempt and not about the job. A new run records its own attempts, and each of them blocks until it is completed or reviewed. If a new run did use the old attempt, its row would change, and the receipt would no longer match. A deleted job cannot start again, so its receipts stay valid.

**One view decides.** `unresolved_text_attempts` lists the attempts that block. The activation check, the recovery script and the runbook use it.

**Nexus does not close such attempts by itself.** It does not know whether the provider finished the request or charged for it. `completed` with an invented result would say something that nobody saw, and Retry and the cost summary read these results. At startup, another worker may also still be waiting for an answer.

## Consequences

- Provider results, costs and usage never change. A receipt is an extra record.
- The procedure stays offline and needs a review. After a process stop or a cancelled turn, the next activation can need it.
- Requests outside a job (`direct`) have no state that proves their end. They cannot have a receipt, and an open one still blocks.
- The table and the script keep their names, although they now cover more than cancelled jobs.
- The view `cancelled_dispatch_evidence` stays for older versions only.

## Alternatives

- **Leave empty columns out of the hash.** This needs no list, but a new column with a default value would make all receipts worthless again.
- **Let the activation check accept every attempt below a finished job.** At that point no process reports, no lease is valid, and the tables are locked, so the request can hardly still run. This would make the procedure unnecessary in most cases. It would also remove the review, so it needs its own decision.
