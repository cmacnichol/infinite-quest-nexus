# Generation Error Observability Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or, if explicitly authorized, superpowers:subagent-driven-development to implement this plan task by task. Steps use checkbox syntax for tracking.

**Goal:** Make every generation failure diagnosable using bounded, correlated, durable operational evidence, without altering generation, provider selection, content safety decisions, or recovery behavior.

**Architecture:** Extend the existing structured Pino lifecycle events, private failure diagnostic, physical attempt evidence, and public diagnostic projections. Treat a failure observation, the outcome of recording it, and the eventual job state as separate facts. Preserve existing authoritative campaign and provider-attempt boundaries.

**Tech stack:** TypeScript, Zod, Pino, PostgreSQL, Vitest, Playwright.

**Spec:** This plan implements the existing [provider transport ADR](../../architecture/0012-provider-transport-deadlines.md), [provider diagnostics runbook](../../runbooks/provider-failure-diagnostics.md), and [logging conventions](../../operations/logs-and-correlation.md). The scope, acceptance criteria, and design decisions below supplement those documents.

**Baseline:** November 25 investigation at `60a987ad`. December 2, 2026 plan review against `2fb32003`. This document defines the implementation and verification scope.

## Initial implementation

The first change records provider receipt in direct and prepared execution, names the primary checkpoint and preview phases, and records the terminal error before the guarded failure write. The worker's fallback logs carry job and claim identifiers when available. They use fixed error codes.

The second change records post-response failures with the operation and invocation that received the provider result. It covers returned identity, attempt finalization, response-contract binding and completion, accounting, validation evidence, review writes, and commit. Review writes remain inside the worker's failure handler until they settle. Reclaimed primary checkpoints log their origin without reporting a new provider call.

The isolated PostgreSQL cases cover checkpoint-write failure and commit rollback. The test database was unavailable in the local environment. Player-facing diagnostics remain a separate implementation task.

## First priority: trace failures after a provider response

The December 2 report describes a failed generation with a successful upstream call. The available source confirms several local failure paths after a response arrives. The latest job's runtime evidence was unavailable during the review, so its failing operation remains unconfirmed. The November 25 streaming rejection is a separate diagnostic case.

| Checkpoint | What to establish |
| --- | --- |
| Response received | The provider invocation resolved with a result. HTTP 200 and stream start establish earlier milestones. A stream can still end with an embedded error. |
| Physical attempt recorded | The prepared executor validated returned identity and recorded the attempt under the active reservation. It currently does this before returning to Story Engine. An exception here can reach provider-failure classification even after the invocation resolved. |
| Response contract and accounting recorded | Story Engine checked the returned request binding, completed the saved invocation, and recorded cost. Both current `turn_generation_provider_completed` log sites run after cost recording. Its absence is ambiguous. |
| Primary result checkpointed | Story Engine saved the primary result and flushed the final preview. These operations currently run between the `story_generation` and `story_validation` phase wrappers, so a failure can inherit the previous phase. |
| Validation and review resolved | Output parsing, validation evidence, and review or later provider operations each have their own outcome. Correlate the failing operation with the corresponding invocation. |
| Accepted turn committed | The worker entered the commit phase and the database transaction returned a turn ID. Confirm `result_turn_id` and the accepted ledger before attributing a displayed failure to the commit. A committed turn with a browser error points to monitoring or result delivery. |

### Read-only triage for the latest job

1. Obtain the failed generation job ID and timestamp from Activity or the job snapshot. Record the observed build and job status where available.
2. Check the existing worker events for that job and claim attempt. Start with `turn_generation_provider_completed`, `turn_generation_accounting_failed`, `turn_generation_phase_failed`, `turn_generation_validation_completed`, `turn_generation_failed`, and `turn_generation_completed`. Compare `storyOperation` and available provider response IDs. A continuity or repair call can fail after the primary call succeeds.
3. Use the owner-scoped [provider diagnostics query](../../runbooks/provider-failure-diagnostics.md) with the exact job ID. Read the physical attempt outcome, timestamps, and safe failure evidence. If needed, add a job-only read of status, `result_turn_id`, and the named `lastFailureDiagnostic` fields `phase`, `code`, and `attemptNumber` under the same owner and job predicates. Report absent evidence as unknown. Treat a physical attempt with `outcome = 'succeeded'` as evidence for that specific invocation.
4. Record the last confirmed checkpoint, first failed operation when evidenced, and final durable job state. If existing evidence stops after the upstream response, use the priority task below to close the gap. Historical failures can be investigated from existing records.

## Evidence and problem statement

On November 25, 2026, three observed jobs terminated 2.2, 5.7, and 9.9 seconds after entering the generating phase. Their retained evidence independently reported HTTP 200, an embedded SSE error with upstream status 400, unknown reason, and no job-level provider response ID. Successful turns occurred between failures. This establishes an upstream streaming rejection signature, not its cause. No raw error payload was recovered; do not infer moderation, authentication, quota exhaustion, malformed requests, or any particular provider from this signature alone. Container logs were inaccessible during the investigation.

Current gaps confirmed in source:

| Area | Existing behavior | Required improvement |
| --- | --- | --- |
| Public generation diagnostics | `generation_failed` is the generic code; valid evidence may already contain statuses. | Present observed status and source without inventing a reason. |
| Client presentation | `generationProviderFailurePresentation` currently focuses on rate-limit timing. | Also explain observed HTTP/SSE/transport failure using fixed, content-free copy. |
| Durable activity | `captureGenerationActivity` reduces evidence to code and message. | Preserve a minimal, bounded operational classification for historical failures where compatible. |
| Terminal worker logging | `turn_generation_failed` is emitted only after a successful guarded state write. | Record the original observation independently of the guarded-write outcome. |
| Worker fallback | Generation worker catch blocks emit arbitrary exception messages. | Replace with a finite, safe exception classification; never log arbitrary provider or database error text. |

## Global constraints

- Observability only. Do not modify text/image providers, provider routing, presets, prompts, request payloads, model selection, content safety checks, retry eligibility, retry counts, lease behavior, or recovery actions. Provider safety refusals remain terminal for the rejected request; never convert them into retries, rerouting, or instructions to circumvent a refusal.
- Do not generate or replay a live request to investigate a historical rejection. Use exclusively benign synthetic fixtures and deterministic mock providers.
- Never record raw prompt text, narration, private reasoning, rejected output, raw provider messages, unrestricted headers, credentials, request bodies, or SQL statement/parameter contents. Use closed enums, validated numeric statuses, bounded identifiers, and fixed descriptions.
- Keep existing owner/campaign/job scope and authoritative turn/Chronicle transaction behavior. No cross-campaign lookup; no attempt may change another attempt's evidence.
- HTTP 200 and embedded upstream 400 are separate observations. Unknown or missing evidence remains unknown. An absent provider response ID is not proof that no response or output was emitted.
- Treat logging as best effort; it must not alter the primary outcome. A failed database write must never be represented as a durable failed job. Cancellation, lease loss, and successful completion must retain their current semantics.
- Follow [repository testing requirements](../../workflows/testing.md) and [deployment runbook](../../runbooks/deployment.md). No production changes, migration, live provider probes, or rollout as part of this planning task.
- Prefer existing contracts and storage, avoid new dependencies, and use additive compatible changes. No modification to the reference root `index.html`.

## Design and file map

| File | Responsibility |
| --- | --- |
| `packages/contracts/src/provider-failure.ts` | Validate and project existing bounded provider status, source, and reason evidence. |
| `packages/contracts/src/generation-review.ts` | Keep fixed public failure descriptions and strict private/public boundaries. |
| `services/runtime/src/generation-executor-adapter.ts` | Emit observation and persistence outcomes with a common correlation context; retain original diagnostic. |
| `packages/story-engine/src/preset-route-execution.ts`, `services/runtime/src/prepared-text-executor.ts` | Instrument response receipt and physical-attempt finalization at the prepared execution boundary. |
| `services/worker/src/worker.ts` | Safe, correlated fallback handling for claim/execution exceptions. |
| `packages/database/src/generation-execution-repository.ts` | Guard and atomically record durable state plus Activity, with no change to lease/state rules. |
| `packages/database/src/generation-activity.ts` | Retain safe, attempt-specific historical classification, never stale prior-attempt data. |
| `packages/contracts/src/activity.ts` | Maintain the closed, versioned, 4 KiB Activity wire contract. |
| `packages/client-core/src/generation/projection.ts` | Pure status presentation, shared by any supported consumer. |
| `apps/web-next/src/story-player-view.ts` | Present validated diagnostics without affecting available controls. |
| Relevant tests and existing operations docs | Regression coverage, safe operator workflow, rollout/rollback evidence. |

## Review focus

1. The same generic error occurs with or without structured evidence: distinguish observed statuses from an unknown cause (Tasks 1 and 3).
2. A database/lease failure occurs while recording an unrelated generation failure: preserve the original observation without falsifying job status (Task 2).
3. A later failure reuses the same job ID but has a different claim attempt: do not attach stale evidence (Tasks 2 and 4).
4. A provider response contains secrets or arbitrary free-text despite an ostensibly valid error: nothing outside the allowlist reaches logs, persistence, or player diagnostics (Tasks 1 and 2).
5. Historical rows, old clients, and mixed-version workers have no new fields: render existing diagnostics gracefully without changing job semantics (Tasks 3 and 4).
6. A provider invocation resolves and a local stage fails before commit: identify the last confirmed milestone and exact failing operation (Task 0).

---

## Task 0: Instrument the handoff from provider response to accepted turn

Implement this task first, alongside Task 2's terminal logging changes where they share a catch boundary.

**Files:** `packages/story-engine/src/preset-route-execution.ts`, `services/runtime/src/prepared-text-executor.ts`, `services/runtime/src/generation-executor-adapter.ts`, `packages/database/src/generation-execution-repository.ts`, `tests/unit/preset-route-execution.test.ts`, `tests/unit/prepared-text-executor.test.ts`, `tests/unit/generation-executor-adapter.test.ts`, `tests/integration/preset-generation-workflow.integration.test.ts`, and `tests/integration/generation.integration.test.ts`.

**Interfaces:** Use the existing job and invocation correlation. Add a best-effort `turn_generation_provider_result_received` observation for Story calls when the transport invocation resolves, with `generationJobId`, `campaignId` and `jobAttempt` when known, `storyOperation`, and validated invocation, physical attempt, and response IDs when available. The prepared path must observe receipt before returned-identity checking and physical-attempt completion. The direct path must observe receipt before contract and accounting writes. Emit once per received physical result. Record resumed results from a saved checkpoint as checkpoint reuse, with the current claim identified separately from the producing attempt.

- [ ] Add a unit regression with a complete, valid synthetic response and injected failures at each supported boundary. Cover returned identity checking, physical-attempt completion, response-contract binding and completion, cost recording, primary checkpoint, preview flush, validation attempt storage, review, entry to commit, and the commit transaction. Include a later auxiliary provider failure after a successful primary call. Assert the first failing phase and operation, the response receipt evidence, and the absence of an accepted-turn success event.
- [ ] Add tests for a clean success, an HTTP 200 stream with an embedded error, and a resumed checkpoint. Assert the clean success records a single receipt before local finalization and exactly one accepted turn. Assert the streaming error has no resolved-result milestone. Assert checkpoint reuse does not create a new provider receipt or dispatch.
- [ ] Run `pnpm exec vitest run tests/unit/preset-route-execution.test.ts tests/unit/prepared-text-executor.test.ts tests/unit/generation-executor-adapter.test.ts`. Confirm the new phase and correlation assertions expose the current gaps.
- [ ] Add narrow phase boundaries around local work between receive and commit. Reuse the phase logging helper and include the failing stage in Task 2's pre-persistence observation. Use explicit stages for physical-attempt finalization, response-contract completion, accounting, primary checkpoint, preview flush, validation and review, and commit. Preserve the original operation and failure classification through outer catches. Use closed error classes and a small allowlist of database error codes where the error supplies one. Keep arbitrary exception text, SQL details, response data, and provider messages out of logs.
- [ ] Persist the exact local phase through the existing private `lastFailureDiagnostic.phase` field when the guarded failure write succeeds. Match the recorded attempt to the active claim. Keep the original phase and failure code on the observation if the failure write is rejected or throws. Allow the existing public projection to display a fixed description supported by the evidence and preserve its version compatibility. Keep private attempt identifiers and database details in operator diagnostics.
- [ ] Run the focused unit suites and isolated integration suites above. In PostgreSQL, exercise a successful response followed by a failed checkpoint write and a rolled-back accepted-turn commit. Verify the original job/attempt correlation, single provider invocation, unchanged accepted turn and Chronicle, and preserved behavior for replay, cancellation, and lost leases. Verify a failure of the logger leaves execution results intact.
- [ ] Commit with `fix: trace generation after provider response`.

## Task 1: Establish and test the safe operational vocabulary

**Files:** `packages/contracts/src/provider-failure.ts`, `packages/contracts/src/generation-review.ts`, `tests/unit/provider-failure-capture.test.ts`, `tests/unit/provider-failure-diagnostics.test.ts`, `tests/unit/generation-review-contracts.test.ts`.

**Interfaces:** Reuse `ProviderFailureEvidenceV1`, `ProviderFailureProjectionV1`, `projectProviderFailureEvidence(value: unknown)`, `projectProviderFailure(value: unknown)`, and `projectGenerationFailureDiagnostic(value: unknown)`. Do not expand the raw provider evidence envelope or its vocabulary to infer a more specific cause.

- [ ] Add a benign synthetic SSE test named “preserves actual HTTP status separately from unknown upstream rejection”. Assert HTTP 200, upstream 400, `source: "sse_error"`, `reason: "unknown"`, and absence of raw message/payload canaries in both projections.
- [ ] Add cases for absent/malformed/oversized metadata, unsupported codes and invalid numeric statuses. Assert safe null/unknown behavior; test explicit refusal remains a refusal and is not presented as a retry recommendation.
- [ ] Run `pnpm exec vitest run tests/unit/provider-failure-capture.test.ts tests/unit/provider-failure-diagnostics.test.ts tests/unit/generation-review-contracts.test.ts`. Identify existing coverage and add only missing assertions; document whether characterization cases already pass.
- [ ] If a test exposes a boundary defect, correct only the projection or validation boundary. Retain the V1 field limits and the distinction between operator-only and public fields.
- [ ] Repeat focused tests; all must pass. Review the diff for unrelated provider dispatch or recovery changes.
- [ ] Commit: `test: pin safe provider failure evidence`.

## Task 2: Separate failure observation from persistence outcome

**Files:** `services/runtime/src/generation-executor-adapter.ts`, `services/worker/src/worker.ts`, `tests/unit/generation-executor-adapter.test.ts`, `tests/unit/worker-concurrency.test.ts`, `tests/integration/generation.integration.test.ts`.

**Interfaces:** Preserve the existing `markFailed` repository API and `GenerationFailureDiagnostic` contract. Extend structured event output, not public error strings.

- [ ] Add tests named “logs observed failure before guarded persistence” and “distinguishes persistence rejection and exception”. Use a benign synthetic internal exception. Assert one `turn_generation_failure_observed` per caught terminal error with job, campaign, claim attempt, worker, phase, finite failure classification and duration. Test `markFailed` returning true, returning false, and throwing. Assert `turn_generation_failed` exists only when the transition commits; otherwise assert a separate `turn_generation_failure_recording_failed` with outcome `not_applied` or `exception`.
- [ ] Add a fallback worker test for a thrown execution/claim error containing synthetic sensitive text; assert the arbitrary message is absent and correlation IDs are present when known. Assert a logging sink failure does not change job results or lease behavior.
- [ ] Run `pnpm exec vitest run tests/unit/generation-executor-adapter.test.ts tests/unit/worker-concurrency.test.ts` and confirm new behavioral assertions fail before implementation.
- [ ] Emit the original observation before the guarded terminal write, using the existing bounded classifiers and phase context. Observe the write result separately; preserve the original exception classification even if recording fails. A recording exception still follows the existing worker/lease recovery path; do not force a state update.
- [ ] Replace arbitrary exception-message logging in the generation claim/execution fallbacks with bounded classification and fixed text. Do not modify other optional worker lanes.
- [ ] Repeat unit tests; run focused real-PostgreSQL generation tests. Assert accepted-turn ledger, campaign state, Chronicle, cost and attempt authority remain as before; do not introduce additional provider calls.
- [ ] Commit: `fix: correlate generation failure recording outcomes`.

## Task 3: Present observed evidence consistently

**Files:** `packages/client-core/src/generation/projection.ts`, `apps/web-next/src/story-player-view.ts`, `tests/unit/safe-generation-diagnostics.test.ts`, `tests/unit/web-next-story-generation.test.ts`, `tests/unit/client-core/generation-machine.test.ts`, `tests/e2e/generation-integrity-diagnostics.e2e.test.ts`.

**Interfaces:** Extend the existing pure `generationProviderFailurePresentation(value: unknown, nowMs: number, time)` description output. Preserve its return type and advisory timing semantics; never use presentation information to authorize an action.

- [ ] Add tests for an SSE error with unknown reason, a direct non-2xx HTTP rejection, a transport error without HTTP response, null/invalid evidence, and explicit refusal. For the unknown SSE fixture, assert copy separately identifies HTTP 200 and upstream HTTP 400 and says the specific reason is unavailable. Assert no raw text or private provider details appear. An explicit refusal must remain a refusal, without bypass guidance.
- [ ] Test the public job projection for proven local checkpoint, validation, and commit failures. Keep the existing envelope and code. Use a fixed message per confirmed stage, such as "The response was received, but the generation checkpoint could not be saved." Keep validation rejection, review required, and result-delivery states distinct. Preserve the generic message where evidence cannot support a more specific description and keep Activity V1's code/message pairing.
- [ ] Assert the same safe explanation survives polling, SSE, and campaign hydration; confirm existing snapshot reconciliation still notices changes to evidence. Inspect existing tests and add missing assertions only.
- [ ] Run `pnpm exec vitest run tests/unit/safe-generation-diagnostics.test.ts tests/unit/web-next-story-generation.test.ts tests/unit/client-core/generation-machine.test.ts`; verify new copy assertions fail.
- [ ] Extend the pure presentation helper with fixed, source-aware status copy; keep null/absent evidence generic. Use existing verified diagnostic rendering in the replacement Story UI. Render text safely, do not introduce new controls, and do not change the root reference HTML or add unrelated legacy features.
- [ ] Repeat unit tests and run the focused diagnostics browser test using benign fixtures. Capture desktop and 390x844 screenshots; verify an unknown reason is clearly distinguished from a confirmed cause and state is unchanged by reading diagnostics.
- [ ] Commit: `fix: show observed generation error status`.

## Task 4: Improve historical operational evidence without breaking Activity readers

**Files:** `packages/database/src/generation-activity.ts`, `packages/contracts/src/activity.ts`, `tests/unit/activity-contracts.test.ts`, `tests/unit/activity-projection.test.ts`, `tests/integration/activity-generation.integration.test.ts`, `tests/integration/provider-failure-diagnostics.integration.test.ts`.

**Interfaces:** Keep the existing strict Activity V1 event shape and fixed code/message pairing unless an explicitly reviewed compatible contract version is introduced. The physical-attempt evidence ledger remains the authoritative detailed history. Prefer using existing correlated operator evidence rather than broadening public Activity payloads.

- [ ] Characterize existing Activity snapshots for failed/recoverable jobs, retries, discarded jobs, and old rows. Assert events retain the correct job ID and claim attempt, no stale cause from an older attempt, and nothing private. Confirm legacy strict V1 readers still parse emitted events.
- [ ] Add a real-PostgreSQL test recording two benign failure observations on distinct attempts and reading back their bounded physical-attempt evidence. Assert the historical records retain each attempt's own observed status and source; no overwrites or inference from a subsequent success. Test missing evidence as unknown and another owner/campaign as excluded.
- [ ] Run `pnpm exec vitest run tests/unit/activity-contracts.test.ts tests/unit/activity-projection.test.ts` and focused isolated Activity/provider diagnostics integration suites. Identify any failing evidence-preservation regressions.
- [ ] Correct missing or stale evidence correlation only if exposed by tests. Use existing private durable storage and operator logs; retain strict V1 public compatibility. If richer Activity display would require a new public wire/schema version, document it as a separate design decision rather than silently expanding a strict contract or modifying old events.
- [ ] Repeat focused checks, including mixed old/new fixture readers; validate the 4 KiB boundary and that no new migration is needed for the planned scope.
- [ ] Commit: `fix: preserve attempt-scoped failure history` (or test-only commit if existing behavior already satisfies the tests).

## Task 5: Operator documentation and release verification

**Files:** `docs/operations/logs-and-correlation.md`, `docs/runbooks/provider-failure-diagnostics.md`, a new verification note under `docs/review/`, and screenshots under `docs/review/assets/generation-error-observability/`.

- [ ] Document the three distinct events: failure observed, failure recording not applied/exception, and durable failed state. Explain how to correlate by generation job ID plus claim attempt and phase, and how to interpret HTTP status versus embedded streaming status. Do not include private campaign content or raw provider responses.
- [ ] Document the operator trace from result receipt through physical-attempt finalization, response-contract completion, accounting, checkpoint, validation, review, and accepted-turn commit. Correct the description of the existing provider-completed event to reflect its position after cost recording. Exercise the runbook against the synthetic post-response failures.
- [ ] Document compatibility: no database schema or prompt protocol change is planned; old records remain unknown and existing Activity V1 events remain valid. Keep rollback to the prior compatible binary; retain captured evidence.
- [ ] Run the relevant unit suites, isolated real-PostgreSQL integration suites, `pnpm test:unit`, `pnpm check`, `pnpm build`, and the focused browser diagnostics tests. Use the repository's nested-worktree exclusion guidance if applicable. Report passed, failed, and skipped separately with reasons. No live provider check or paid historical replay is required or authorized.
- [ ] Verify coverage of failed and successful neighboring jobs, unchanged accepted turn/state/Chronicle, owner isolation, missing evidence, redaction canaries, worker recording failure, and unchanged retry/dispatch semantics.
- [ ] Check the full scoped diff, local documentation links, and `git diff --check`. Attach screenshots for visible UI changes and separate deterministic fixture results from real database and live-provider evidence.
- [ ] Commit: `docs: document generation failure correlation`.

## Acceptance criteria

- Every observed terminal failure has a correlated operational record even when its guarded state transition cannot be recorded, subject to log sink availability.
- For a complete provider response followed by a local failure, the trace identifies the provider invocation, last confirmed checkpoint, and failing operation. A later provider operation has its own correlation. A successful accepted-turn commit has a durable turn ID.
- Valid existing public evidence with HTTP 200/upstream 400 is no longer displayed only as an unexplained generic failure; the specific reason remains explicitly unknown.
- A persistence failure and the original failure remain distinct. No false failed/completed job status is reported.
- No secrets, raw data, story content, arbitrary exception/provider messages, or private reasoning enter new diagnostic surfaces.
- Historical diagnostics remain attempt-scoped; existing records and Activity V1 consumers remain compatible.
- No provider dispatch, safety refusal handling, retry/routing decision, generation behavior, or campaign authority changes.
- All applicable tests and documentation checks pass; skips and their reasons are explicitly recorded.

## Non-goals

Determining the exact reason for the observed historical upstream error where evidence is unavailable; adding arbitrary raw-error capture; diagnosing account/quota status from a generic HTTP code; provider routing/fallback changes; retry modifications; content-generation optimization; deployment; changing schema or prompt protocol without a separate reviewed requirement.
