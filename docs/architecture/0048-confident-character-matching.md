# ADR 0048: Confident character matching

## Status

Accepted 2026-12-02. The server side is implemented by Phase 7a (2026-12-06); the review and settings screens follow in Phase 7b. Supersedes the "does not alter aliases" clause of [ADR 0041](./0041-campaign-cast-unique-name-matching.md) and extends its policy set; the rest of ADR 0041 stands. Amends D32 of the [character tracking design](../superpowers/specs/2026-11-30-character-tracking-and-cast-generation-design.md) for one flag and implements its D38. Records §4.4 and §7.5 of the [character editor redesign](../superpowers/specs/2026-12-02-character-editor-redesign-design.md) and its decisions D-R8, D-R9, D-R10, D-R16, D-R17, D-R18, D-R24, B-1 and B-2. The Context section describes the code before Phase 7a. Terms follow [CONTEXT.md](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md).

## Context

The identity policy is chosen only from the installation flag `CAST_AUTO_MATCH_ENABLED`: `unique_name` when it is on, otherwise `strict` (`services/runtime/src/provider-application-composition.ts`, line 410). The flag defaults to `false` (`packages/database/src/config.ts`, line 311), and D32 did not turn it on. No campaign can choose its own matching, and D38 is not implemented.

Strict matching needs corroboration that ordinary prose rarely gives, so most returning characters land in review. Review lists duplicates and phrases such as "your father" as if they were people, one at a time, with no suggested answer. Nothing lists Automatic matches.

## Decision

A new identity policy, `confident_v3`, with a new discovery prompt identifier, adds these rules to `unique_name`:

- **Automatic match on an exact name or alias.** As in ADR 0041.
- **Automatic match on a unique partial name.** A first or last name token attaches when it matches exactly one identity in the complete campaign identity snapshot, including ignored and omitted-hint identities. It must match no world-only roster name, and the passage must hold no other candidate. Partial names with more than one candidate go to review. The rule is on from its first release. The labelled fixture set measures it; it does not gate it. Some models name the right person in full where the narration has only a part of the name. Nexus then reads the name as that part, and the part has to pass the same checks (2026-12-24).
- **Learned alias.** When the user confirms a match in review, the matched form becomes an alias of that Cast member. Automatic matches never teach aliases. A Learned alias records its provenance ("Learned from turn N"), is shown on the character page, and is removable. Removal affects future turns only; matches already made through it stay individually undoable. Undoing the confirmed match removes the alias it taught.
- **Non-character rule.** Role nouns and kinship or relational phrases are not admitted as new identities. They may still record a mention when they resolve to a known Cast member by alias. A user's *Not a character* answer becomes a per-campaign Non-character rule. A rule blocks only its exact phrase, compared case-insensitively and ignoring a leading article. It never blocks a phrase equal to a known name or alias. It never filters a longer phrase that contains it.

Every Automatic match keeps its evidence and can be undone. Ambiguity is never auto-merged. A mention is not presence. Uncertain identities go to review with a ranked suggested target and a reason.

The policy and prompt identifier are frozen with each admission. Old admissions replay unchanged. `castIdentityPolicySchema` (`packages/contracts/src/campaign-cast-discovery.ts`) gains `confident_v3` in the readers phase, before any writer, so a rolled-back binary still decodes frozen admissions.

Matching becomes a campaign setting stored with the campaign character settings: **Automatic when confident** (`confident_v3`) or **Always ask** (`strict`). `CAST_AUTO_MATCH_ENABLED` remains the installation ceiling. When it is off, the campaign option explains why it is unavailable. Its default becomes on. The upgrade that ships the matching phase turns it on unless an operator explicitly saved it as off. This is a deliberate exception to D32's rule that existing installations keep their values. New campaigns default to Automatic when confident. Existing campaigns switch to it on upgrade, for admissions after the upgrade only, with a notice; Always ask stays one click away.

Review changes in both apps. A *Matched automatically* feed lists recent Automatic matches and Learned aliases, each with its quote, target and one-click *Not this person*. *Needs attention* groups items by likely person, pre-selects an answer, and offers *Accept all suggestions* alongside per-group and per-item answers. List, badge and progress counts come from one server read. Dismissals and restores keep [ADR 0044](./0044-source-scoped-cast-review-decisions.md) semantics.

## Alternatives rejected

- **Keep installation-only `strict` or `unique_name`.** Review stays a wall, and campaigns cannot choose.
- **Gate partial names behind the fixture set.** The owner chose to measure, not gate. Wrong Automatic matches may therefore reach users before metrics show them.
- **Learn aliases from Automatic matches.** A wrong match would spread through every later turn. Unique partial names already keep matching through their own rule.
- **Substring Non-character rules.** A rule for "the manager" would hide "the manager's daughter" and could hide real names.

## Consequences

- New persisted shapes: Learned aliases in cast archive v7, the campaign matching setting, and Non-character rules. Readers ship first; older binaries refuse v7 archives with a clear message.
- The first writer of any of these shapes is the rollback boundary. Rollback after it needs a reader-aware binary with the gates off.
- The [campaign cast runbook](../runbooks/campaign-cast.md) and the [instance settings runbook](../runbooks/instance-settings.md) must document the new default, the upgrade switch, the campaign setting and the rollback boundary.
- Wrong Automatic matches cost more than extra review. Mitigation: every Automatic match and Learned alias is undoable, *Not this person* is prominent in the feed, and fixture metrics (review items per turn, wrong attachments) are reported and watched after release.
