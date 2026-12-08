# Character Tracking R0 rollback remediation

Implement the nine findings in the [fresh review](../../review/2026-12-01-character-tracking-r0-fresh-review.md) against 7a5de01d. R0 must round-trip existing later-release authority while continuing to gate new writes.

| Work | Implementation and acceptance check |
| --- | --- |
| C1 and C2 · World photos | Preserve pre-existing roster links through draft edits and publication. Keep new assignments gated. Round-trip the selected character snapshot and verify its asset binding in a System Archive. |
| C3 and I4 · Cast archives | Admit valid Starting Character situation overrides and clears. Use a shared version predicate for receipt-only extensions and preserve or explicitly reject unsafe asset references. Test both positive and negative replay cases. |
| I1 and I2 · Projection | Project valid Starting Character situation and seeded status/appearance with source precedence. Enforce death reversal review even across supersession. Cover correction and retraction. |
| I3 · Review inbox | Separate stored proposal readers from the provider writer contract. Preserve mixed pages and prevent actions from introducing later-release fields. |
| I5 · Photo history | Validate instants at the precision stored by PostgreSQL before comparing history or importing rows. Exercise current, historical and fractional-second boundaries. |
| I6 · Merge | Align merge preview and commit for structured fields and status. Preserve authority or return an explicit domain conflict before a misleading preview. Exercise manual and seeded identities. |

Integrate the changes, check documentation against the new behavior, run type/lint and focused unit and PostgreSQL tests, then examine the complete diff and run the broader unit suite. Record environmental skips separately from passing tests.

## Verification results

- Passed project checks, production build, and 243 focused unit tests across nine suites.
- Full unit suite recorded 5,925 passes, seven failures and 44 skips. The failures concern Windows junction or symlink scenarios in the archive I/O, asset archive and private continuity artifact tests. The sandbox denied link creation.
- Nine PostgreSQL integration suites were selected. Global setup could not access the Docker Desktop pipe, so database round trips and migration rollback remain unverified.
- Relative documentation links resolved and the tracked diff passed the whitespace check.

## Completion

The remediation was finished and run against PostgreSQL on 2026-12-01. Rulings applied:

- **Seeded fixed-field dismissal.** Details on fields R0 writes (`castFieldSchema`) keep the earlier refusal, dismissal included (`cast_fixed_field_override`). Only newer tracked fields can be dismissed, so a rollback inbox cannot get stuck. The review-decision reader, its dismissed-review page and the domain review target now use the persisted proposal schema; they previously parsed stored proposals with the provider writer schema, which failed when a newer field was dismissed.
- **World draft saves.** Deleting a photographed character is allowed and drops its link. Changing a remaining character's photo, setting it to null, or removing the `world_version_asset` binding it still needs fails as `invalid_transition` with issue `photo_change_unsupported`, the character index and field `photoAssetId`. The HTTP adapter passes that issue through with its own message. A stored link without a binding is not authority and is dropped as before; a newly supplied link is dropped as before.
- **System Archive snapshot photos.** The export omits an unbound `characterSnapshot.photoAssetId` from that campaign's record instead of failing the backup; bound ones are exported. Import still refuses a snapshot photo that is not bound.
- **Discovery evidence.** `resolveCastDiscoveryEvidence` again pushes the original observation (only narrowed to the R0 field type). No test needed the normalised copy.
- **Merge guard.** Preview and commit agree. A manual source that alone holds a newer hair observation previews and commits, and the hair travels as an observation (no override is written). Conflicting newer-field values are refused by both with `cast_merge_invalid`. An ordinary merge of two pre-R0-shaped characters previews and commits.

Root causes of the failures found on the first PostgreSQL run:

- Three System Archive round trips in the cast portability suite failed on "cast receipt asset is not in the archive". The new receipt-only photo test planted receipts naming assets that do not exist into the suite's shared owner; later owner-wide exports carried them. The test now deletes its campaigns. The import check now validates receipt assets against the destination, as the cast photo check does, instead of the in-transaction asset set, which per-domain restores do not populate.
- The rollback discovery test published a proposal with no existing same-name character, so it was applied rather than held. The fixture now creates the existing character.
- The precision test expected a value (`.123456Z`) it never wrote; the correct expectation is `.000002Z`.
- The transferred-campaign System Archive test moved the shared campaign to another world, which left its generation-context binding pointing at the original world. The test now inserts a separate transferred campaign. The photo logic was correct.

Verification: `pnpm check` passed. `pnpm test:unit` passed 5,933 tests in 455 files with 44 skipped. All 38 integration files whose names contain cast, archive, world-campaign, portability, migration or generation-execution passed, one file at a time; the only skips are the existing Linux-only suites and tests.
