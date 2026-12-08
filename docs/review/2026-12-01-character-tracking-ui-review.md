# Character tracking: visual interface review (R0 branch)

Date: 2026-12-01. Branch `worktree-character-tracking-r0` at 9c62a3ae, built as a Docker image and run on port 8091 against a throwaway copy of the local database (67 campaigns), with migrations 0136–0139 applied. Cast settings mirrored the local deployment (editing, discovery, auto-match, context and backfill on; lifecycle and presets off). Viewed at 1366×900 and 375×812. Provider credentials were not available, so no story turns or tracking jobs were run.

## Verdict

R0 is the readers-only release, so it was not expected to change what players see, and it doesn't. Every character screen in Nexus and web-next loads and works on the migrated data, with no console errors and no server errors. The one visible change is a small bug the branch introduced (below). None of the new capabilities (status, structured appearance as a group, POV character, reference photos, Game/Storyteller tracker switch, per-campaign character settings) has any UI yet; that is R1–R4 work.

The interface is still clunky, and that is pre-existing. The problems below are what the R1–R4 UI work should fix; they are not regressions.

## Bug introduced by this branch (fixed)

- **Merge preview showed a raw field key.** In the merge dialog's "Fields with no value" list, `state.status` appeared as a raw key next to readable labels, and "Clothing" appeared twice. Cause: the preview path list now includes the tracked fields (`previewCastMerge` iterates `castTrackedFieldSchema`), but the dialog's label map had no entry for `state.status`; and `appearance.clothing` and `state.clothing` were both labelled "Clothing" (that duplicate predates the branch). Fixed by `castComparisonFieldLabel` in client-core ("Status", "Current clothing", "Typical clothing"), used by the merge and promotion dialogs and as the fallback for the review queue's labels. Checked in the rebuilt app: 29 readable, unique labels.

## Pre-existing problems (both interfaces)

Observed on the branch and confirmed identical on main where checked.

### Tracking quietly stops

- Of 67 campaigns, only 3 have any tracked non-player characters. A 245-turn campaign shows only its main character.
- That campaign's tracking started at turn 199, failed at turn 199 ("The text provider failed"), and has not run since. The only sign is a one-line "Character tracking stopped. Your story is saved." at the top of the dialog, and the gap details are hidden inside a collapsed "Tracking and tools" section.
- The main character shows "Last seen turn 0" after 245 turns, and in another campaign "Last seen turn 111" while the story is at turn 233: the Starting Character's last-seen value is not kept current.

### Hard to find

- Nexus: Characters lives in **Setup → Current campaign → Characters**, beside a separate "Edit Character Profile" entry for the same main character. Two doors to one person.
- web-next: Characters lives in **Campaign Tools**, a dropdown of plain grey buttons that does not use the web-next design system. The campaign folio's own "Character" page edits only the main character, so web-next also has two separate places.

### The list

- Each character is a bare button followed by loose lines of text ("Discovered", "Last seen turn 233", "Needs review (4)"). No cards, no photos, no status, no one-line summary in Nexus. web-next wraps each entry in a bordered box, which helps slightly.
- Search needs a separate "Search" button; the filter is a full-width select.
- The list took about 5 seconds to load for a 17-character campaign; opening the review took about 8 seconds.

### The character page

- One "Edit" button per field (15 for the main character), each on its own line, roughly four screens of scrolling. "Edit character" also exists, so there are two editing models on one page.
- Action buttons (Edit, Merge, Remove, Add to world draft, Undo merge, Pin, Ignore) come before any information about the character. On a phone they fill the whole first screen.
- "Current situation" holds Motivations, while location, condition and clothing are usually empty: little situation data is being captured.
- No status, no photo slot, no POV indicator.

### Review ("Needs attention")

- 25 items shown as a wall of chip buttons. Many are obvious duplicates of existing characters (a first name alone next to the full name, the same person listed twice) or non-characters ("your father", "your mother", "manager").
- The count disagrees between screens (25 on the list, "22 items remaining in this pass" in the review).
- Review is one item at a time with a text box plus a separate dropdown to find a match; no suggested match is shown for obvious cases.

### web-next specific

- The story page layout is broken at 1366px (pre-existing, same on main): the header nav wraps and overlaps, the turn-history column is a few words wide, and the status block is unstyled.
- The character dialogs use a brown-grey palette that does not match the web-next blue theme.
- The browser tab title stays "World Library" on every page.
- "Loading worlds" shows a replacement character instead of an ellipsis.

## Recommendations for the R1–R4 UI work

1. **One place for characters.** A single Characters panel that includes the Starting Character, opened from a visible control in the story view (not Setup/Tools menus). Retire the separate "Edit Character Profile" entry.
2. **Card list.** Photo or initials, name, role line, status chip (alive, missing, dead), last seen, a needs-review badge. Instant search and filter chips.
3. **Character page as read-first.** Summary at the top (photo, status, current situation), sections below, one Edit mode for the whole profile instead of per-field buttons. Rare actions (merge, remove, add to world draft) in an overflow menu.
4. **Make tracking failures loud and recoverable.** A banner with the turn range not tracked and a one-click retry, plus the count of untracked turns.
5. **Review that batches.** Group duplicate identities, pre-select the likely match, allow accept/dismiss in bulk, and filter out pronoun-style names.
6. **web-next parity.** Restyle the cast dialogs and Campaign Tools menu with the web-next design system, and fix the story page layout.

## Environment used

- Container `iq-r0-ui-review` (image `iq-r0-ui-review:latest`), port 8091.
- Database `iq_ui_review` on the integration test Postgres container.
- Docker volumes `iq-r0-ui-assets` (copy of local images) and `iq-r0-ui-archives`.
