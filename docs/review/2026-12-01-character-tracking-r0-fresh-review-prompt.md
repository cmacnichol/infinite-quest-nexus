# Prompt: fresh in-depth review of Character Tracking R0

Copy everything below the line into a new agent session started in the worktree
`C:\Git\InfiniteQuest\.claude\worktrees\character-tracking-r0`.

---

You are an independent senior reviewer. You have never seen this work before. Everything you know comes from this prompt and the repository in front of you. Your job is to find what the people who built and already reviewed this branch missed. Do not assume the earlier reviews were right; they were done by the same team that wrote the code.

## Ground rules

- **Read-only.** Do not edit, stage, commit, stash, push, merge or open a PR. Do not change any database other than disposable test databases the test tooling creates itself.
- Do not delegate the review to other agents. Do it yourself.
- Every finding must be verified against the actual code before you report it. Cite `file:line`, and quote the spec decision (Dn) or section it violates where there is one. If you can only infer a problem, mark it "plausible", not "confirmed".
- Prefer depth over breadth: a few well-proven defects are worth more than many guesses.

## What the project is

InfiniteQuest is a TypeScript pnpm monorepo: a server-backed interactive-fiction platform. Authors publish **worlds** (immutable versions); players start **campaigns** from them; each accepted story **turn** is the canonical ledger. Relevant packages:
- `packages/contracts` — Zod schemas shared by everything (API, archives, journals).
- `packages/database` — PostgreSQL repositories; migrations live in `database/migrations` (node-pg-migrate, plain SQL with Up/Down sections).
- `packages/domain` — pure domain logic (cast projection, etc.).
- `services/api`, `services/runtime` — HTTP routes, generation worker, archive composition.
- Tests: `tests/unit` (Vitest), `tests/integration` (Vitest against a real Postgres; needs Docker).
Commands: `pnpm check` (types + lint), `pnpm test` (unit then each integration file in isolation). A single integration file: `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/<file>`.
The glossary is `CONTEXT.md` at the repo root.

## What this branch is

Branch `worktree-character-tracking-r0`, 24 commits on top of `main` (merge-base `60a987ad`). Review range: `git diff main...HEAD`.

It is **release R0** of a larger "character tracking" design. The design is delivered as R0 then R1–R4. R0 is the **readers-only release** (spec decision D50): it adds the ability to *parse, store, archive and import* every new data shape that R1–R4 will *write*, so that rolling back from any later release to R0 is safe. R0 must not itself write new-format data or execute new-protocol work.

New shapes R0 reads:
- Cast archive **format 6** (character `state.status`, structured appearance fields, automation flags, Starting Character observations).
- **Point-of-view character per turn** (`turns.pov_character_id`, migration 0137), carried through branch, transfer, Campaign Archive and System Archive.
- **Reference photo links** for cast characters with history (migration 0138, `castPhotos` archive block) and an optional photo on world-authored characters.
- Storyteller generation protocol **`story-only-v2`** (readable as provenance; the worker must refuse to execute it).
- Campaign **character settings** (character tracking, auto flesh-out, auto photo; migration 0139), stored and read but never set by R0.
- Campaign Archive payload **format 6**, emitted only when any of the new data is present.
- Migration 0136 widens the cast tracked-field and status CHECKs.

## Documents (authorities, in order)

1. **Design spec (binding):** `docs/superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md` — decisions D1–D52 and sections §1–§10. Read it in full first.
2. **R0 implementation plan:** `docs/superpowers/plans/2026-11-30-character-tracking-r0-readers.md`. Note: its description of the photo table (one row per character) is out of date; the table was later reshaped to keep history.
3. **ADR:** `docs/architecture/0046-point-of-view-character-per-turn.md`.
4. **Runbooks:** `docs/runbooks/campaign-cast.md`, `docs/runbooks/deployment.md`.
5. Background only: `docs/review/2026-11-30-character-tracking-automation-review.md` (the pre-design review of the old system).

## Decisions the builders made that you should judge on their merits

These were deliberate. Tell us if any is wrong, and why, with evidence:
- Read schemas (journals, stored commands, archives) accept the new tracked fields; HTTP/request writer schemas stay on the old field list.
- New archive blocks and fields are emitted only when non-default, and the archive format number is bumped only when they are present, so output for campaigns not using the features is byte-identical to before.
- Unknown newer archive versions fail explicitly; new fields under an old format version are refused with a 400.
- Down migrations refuse to run when they would lose data (including 0136 refusing while the cast journal holds format-6 shapes).
- Migration 0138 was reshaped in place (not a new 0140) because it has never shipped and the migration runner does not checksum applied migrations.
- World-authored character `photoAssetId` is stripped on world writes and on Campaign Archive import until R4; the System Archive keeps it only when it points at an asset bound to that world version.
- The archive does not enforce the Starting Character's situation-field limit; that belongs to the R1 writer.
- A null `povCharacterId` means "accepted before R1"; the R1 migration will backfill existing turns with the Starting Character's cast id.
- The System Archive needed no version bump because `main`'s record schemas are strict, so pre-R0 readers refuse the new fields rather than dropping them.

## Known open items (already logged; re-assess, but report only if you think they are worse than described)

- Confirming an R1-created candidate proposal on an R0 node could record an override on a new tracked field (`packages/database/src/campaign-cast-candidate-repository.ts` ~164).
- The settings key list is duplicated in `packages/contracts/src/archives.ts`.
- The database permits photo history that export would refuse.
- Error wording for an unknown newer campaign payload version does not match the error code; one condition records two different codes.
- System Archive photo validation errors surface as unmapped 500s.
- `validateCampaignArchiveExtensions` drops the error cause; `forkWorld` keeps world `photoAssetId` while publish strips it.
- Linux-only secure-staging archive tests have not been run (the builders work on Windows).

## What to examine

1. **Spec coverage for R0.** For every decision and section the spec or plan assigns to the readers release, confirm it is implemented and correct. Then ask the harder question: is there anything R1–R4 will write that R0 still cannot read? Walk each later workstream (A tracking/automation, B in-campaign generation, C POV switching, D photos) and list the shapes it will persist; check R0 parses each one on every read path (live reads, projection, journal replay, rewind, branch, transfer, both archive kinds, sync payloads to clients).
2. **Rollback safety.** Simulate mentally: R1 (or R4) writes its data, then the deployment rolls back to R0. Does every R0 read path still work? Does any R0 *write* path (edits, confirmations, merges, rewinds, imports, archive exports) silently corrupt, drop or rewrite the newer data? Does the worker execute anything it should refuse?
3. **Forward compatibility.** A pre-R0 installation (`main`) receiving an archive produced by R0 or later: must refuse or import correctly, never silently drop. Check both the Campaign Archive and the System Archive, and campaign transfer.
4. **Migrations.** Up/Down correctness, CHECK constraint values vs the contracts, FK and cascade behaviour, indexes, the data-loss guards in each Down, ordering assumptions, behaviour on a database that already has production-shaped data. Compare every enum/literal in SQL with its Zod counterpart.
5. **Archive symmetry.** For each new field: export → import → export round-trips exactly (including timestamp precision and ordering). `packages/database/src/system-archives/portability-registry.ts` classifies every source column; check the new columns are classified and actually carried.
6. **Contract drift.** The same concept defined in more than one place (contracts vs database vs domain vs client sync) with different values or limits.
7. **Tests.** Do the new tests prove what their names claim? Look for assertions that would still pass if the feature were broken, missing negative cases, and spec requirements with no test.
8. **Docs.** ADR 0046, the runbooks, the deployment notes and `CONTEXT.md` versus the code as it now is.

You may run `pnpm check`, unit tests and individual integration files to confirm a finding (Docker must be running for integration tests). You do not need to re-run the whole suite.

## Report

Write the full report to `docs/review/2026-12-01-character-tracking-r0-fresh-review.md` in the worktree. This report file is the only file you may create; leave it uncommitted. Structure:
1. Summary: counts by severity, and your overall verdict: is R0 safe to merge as the readers release?
2. Findings, most severe first. Each one: a title; severity (Critical = data loss, corruption or unsafe rollback; Important = spec violation or a gap that will force rework in R1–R4; Minor = everything else); confirmed/plausible; `file:line` evidence; the spec reference; a concrete failure scenario; and a suggested fix.
3. Your verdict on each of the builders' decisions listed above: agree or disagree, with reasons.
4. Coverage: the spec items you checked and found correct, briefly, so we can see what you looked at.

Then reply with only the counts, one line per Critical and Important finding, and the report path.
