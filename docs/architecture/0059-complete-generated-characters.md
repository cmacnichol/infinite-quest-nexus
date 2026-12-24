# ADR 0059: A generated character comes back complete

## Status

Accepted on 24 December 2026. It changes the completion rule of [ADR 0027](./0027-generated-world-completion-contract.md) for the profile of a generated character.

## Context

[ADR 0023](./0023-structured-character-profiles.md) says that creative character generation may add new details. The instructions said the opposite: "Keep unknown details empty instead of using placeholders". The rule was meant to stop filler text. Because a short request leaves most of a character unknown, the model could leave most of the profile empty, and the application accepted any character with a name, a role, a background, and one motivation, goal or hook.

## Decision

**Every creative path asks for a filled-in profile.** This covers a new or regenerated playable character, a supporting character, a character of a generated world, and an imported character that is completed from its import. What the user, the seed or the current character says comes first. For everything else the model writes a specific detail that fits. Placeholders stay forbidden. The rule stands in the fixed contract, so it also replaces the old sentence in a saved prompt template.

**Four fields may stay empty:** `identity.aliases`, `story.otherGuidance`, `appearance.otherVisualDetails` and `unclassifiedNotes`. Statistics and trackers are suggested, but may also stay empty, because a world can do without them.

**Empty fields cost one more request, never the character.** An answer with empty fields is refused once, and the repair request names them. The second answer counts even if it is still not complete, and takes what it lacks from the first. If the second request fails or its answer is broken, the first answer is used. The request for a supporting character does not carry the rejected answer, so its two answers are not mixed: the fuller one counts.

**Flesh out completes a character of a campaign in the same way.** It offers a value for every blank field that the character can store, and asks once more for the ones an answer left out or that could not be used. `story.goals` may also stay empty there, because the story writes goals as it goes. Goals, and the current clothing of a character without a profile, are saved as State Edits, so a later story fact replaces them. Nothing is saved until the player confirms it, and the tag still says which values a quote supports and which are invented. The automatic run keeps its limit of one call for each character, so it may leave fields blank.

**One bad value costs one field.** Flesh out reads every value of an answer by itself. A citation that is not an evidence ID counts as no citation, and the value becomes a suggestion. An ID that does not support the value still drops it. The page names every field that got no value.

**Flesh out says who "you" is.** A world and its scenes speak to "you". With only that to go by, the model took the role, the past and the pronouns of the Starting Character for the character it had to complete. The request now names both people: the world speaks to the Starting Character, and a scene to the character who led its turn.

**No invented facts about other characters.** A character may have an opinion of somebody in the roster. A shared past, a habit or a secret of that person would contradict or bypass their own profile, so the model invents other people for such ties.

**Paths that read facts stay strict.** Organizing a profile, story-source worlds and characters read from a campaign's story leave unknown fields empty.

## Consequences

- Answers are longer, and some characters need a second request. A generated world has three or four characters.
- The prompt protocols are `character-authoring-v4-complete-profile`, `supporting-character-v2`, `imported-character-v1` and `cast-flesh-out-v2`. The shape of an answer did not change.
- A saved authoring job of protocol `character-authoring-v3-validated-profile` still runs. After a rollback, the older version refuses unfinished jobs that were saved with v4; they have to be submitted again.
- The filter that removes credentials from fiction no longer removes an ordinary word after "secret", "token" or "password". It cut "a secret replacement" out of a role, and out of the text that models get. It still removes a value with digits, symbols or mixed case, and anything after `=` or `:`.
