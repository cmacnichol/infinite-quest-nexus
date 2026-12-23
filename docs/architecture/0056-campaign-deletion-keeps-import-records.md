# ADR 0056: Campaign deletion keeps import records

## Status

Accepted on 22 December 2026.

## Context

Every portable import writes an `imports` record, a durable operation that names it, and, when the file holds images, normalized asset publications that name it too. Operations and publications are kept as audit and recovery authority. Database triggers forbid deleting them, and an unfinished publication checks the hash, type and status of its import record before it can finish.

Campaign deletion removed the campaign's `imports` record. The foreign keys from those durable rows rejected that, so an imported campaign could not be deleted and the API returned 500.

An owner has one import record per source hash. A record that outlives its campaign would therefore also block the next import of the same file.

## Decision

Campaign deletion leaves import records in place, as World deletion already does. The owner-scoped foreign key clears `campaign_id`. The record keeps its hash, source name, statistics and World reference.

A record without a campaign is not a duplicate. The next import of the same file, under the existing per-file advisory lock, takes the record over: the same row describes the new campaign, with new creation and completion times.

A file that brings its own World creates it again. The earlier World and its versions are not changed, and the World's import record names the new World. Reusing the earlier World would restore imported content over later changes by its owner, and the preview already promised a new World.

World JSON imports follow the same rule. A record whose World was deleted, or only the World version it names, is not a duplicate. The next import of that file creates a new World and takes the record over, including the new source name. A World that lost only its version keeps its draft and is not changed.

## Consequences

- An imported campaign can be deleted, and the same file can be imported again as a new campaign.
- Operations and publications stay intact. Image recovery that was still pending can finish after the campaign is gone.
- Several operations can name one import record, including operations for a deleted campaign. The record describes the latest import. Each operation keeps its own result.
- An owner who keeps the earlier World and imports the file again has two Worlds with the same title.
- Deleting a campaign does not remove the normalized import payload held by its operation, which includes the imported story text. World deletion has the same limit. Removing that text needs a separate retention decision, because the payload is immutable authority.

The change needs no migration. Rolling back the API restores the 500 response and does not damage records.

## Verification

`tests/integration/production-import-export-routes.integration.test.ts` imports, deletes and imports again a story TXT, a legacy story, a legacy story with an image and a Campaign ZIP. It also checks the retained rows, repeated imports and other owners' records, and does the same for a World JSON after its World or only its version was deleted. `tests/integration/world-delete-import-history.integration.test.ts` checks two simultaneous imports of a World JSON after its World was deleted.
