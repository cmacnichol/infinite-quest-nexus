# ADR 0059: A generated character comes back complete

## Status

Accepted on 24 December 2026. It changes the completion rule of [ADR 0027](./0027-generated-world-completion-contract.md) for the profile of a generated character.

## Context

[ADR 0023](./0023-structured-character-profiles.md) says that creative character generation may add new details. The instructions said the opposite: "Keep unknown details empty instead of using placeholders". The rule was meant to stop filler text. Because a short request leaves most of a character unknown, the model could leave most of the profile empty, and the application accepted any character with a name, a role, a background, and one motivation, goal or hook.

## Decision

**Every creative path asks for a filled-in profile.** This covers a new or regenerated playable character, a supporting character, a character of a generated world, and an imported character that is completed from its import. What the user, the seed or the current character says comes first. For everything else the model writes a specific detail that fits. Placeholders stay forbidden. The rule stands in the fixed contract, so it also replaces the old sentence in a saved prompt template.

**Four fields may stay empty:** `identity.aliases`, `story.otherGuidance`, `appearance.otherVisualDetails` and `unclassifiedNotes`. Statistics and trackers are suggested, but may also stay empty, because a world can do without them.

**Empty fields cost one more request, never the character.** An answer with empty fields is refused once, and the repair request names them. The second answer counts even if it is still not complete, and takes what it lacks from the first. If the second request fails or its answer is broken, the first answer is used. The request for a supporting character does not carry the rejected answer, so its two answers are not mixed: the fuller one counts.

**No invented facts about other characters.** A character may have an opinion of somebody in the roster. A shared past, a habit or a secret of that person would contradict or bypass their own profile, so the model invents other people for such ties.

**Paths that read facts stay strict.** Organizing a profile, story-source worlds and characters read from a campaign's story leave unknown fields empty.

## Consequences

- Answers are longer, and some characters need a second request. A generated world has three or four characters.
- The prompt protocols are `character-authoring-v4-complete-profile`, `supporting-character-v2` and `imported-character-v1`. The shape of an answer did not change.
- A saved authoring job of protocol `character-authoring-v3-validated-profile` still runs. After a rollback, the older version refuses unfinished jobs that were saved with v4; they have to be submitted again.
