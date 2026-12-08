# ADR 0051: The cast journal owns the Starting Character profile

## Status

Accepted

## Context

Every campaign character except one kept its profile in the cast journal (`campaign_cast_events`). The Starting Character's profile was in two columns of its campaign row, `campaigns.character_profile` and `character_profile_revision`. A section of its page could hold both kinds of field, so one Save could send two requests, and the second could fail after the first had succeeded.

## Decision

The journal command `set_starting_profile` is the authority for the Starting Character's profile. `writeStartingCharacterProfile` is its only writer.

1. **The command holds the whole profile,** with its revision number and the source of the edit. `seed_profile` and `edit_authored_profile` need a world entry and world evidence, and a Starting Character may have neither.
2. **Its effective turn is 0.** A profile edit survives a rewind, as it did before.
3. **For one release, the higher revision wins.** In Phase 9b the view `campaign_starting_profiles` compares the journal with the campaign row, and takes the journal when they are equal. Each save also writes the row, so that Phase 9a can read and edit the profile. An edit made there has a higher revision and wins when Phase 9b returns. No repair is needed. From Phase 9c the view reads the journal only.
4. **Archive formats do not change.** Exports leave the command out, because the profile, its revision and its edit history are already in the campaign record. Every import, branch and transfer writes the command again in the new campaign.
5. **The generation base identity does not change.** `characterProfileRevision` and the fingerprint come from the view and keep their values.
6. **The migration skips a campaign with an unfinished generation.** A new event raises the cast revision, which the queued job has frozen. Such a campaign keeps reading its row and moves at its next profile save. A stored profile that the application cannot read is skipped too.

A section save of the Starting Character is one request, `PUT /api/v1/campaigns/:campaignId/cast/:characterId/starting-profile`. It writes the profile and the State Edits in one transaction, as two events, because they take effect at different turns.

## Consequences

A null profile still means that the campaign reads its world snapshot. There is no event until the first edit, so a campaign that never changed its character behaves as before.

Every profile save raises the cast revision. A page that holds an older cast revision gets a conflict and must read the character again.

A release that does not know the command cannot read a journal that holds it. Phase 9b can therefore go back only to Phase 9a, which reads the command and never writes it.

Phase 9c drops the columns and the route `/character-profile`, after Phase 9b has run for one release. Its migration first moves the campaigns that Phase 9b skipped. It refuses to run, and names the campaigns, when one of them has an unfinished generation or a profile that the application cannot read. An older build needs the columns, so going back from Phase 9c needs a backup.
