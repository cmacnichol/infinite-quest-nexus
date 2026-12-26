# ADR 0057: An illustration prompt describes the people of its passage

## Status

Accepted on 23 December 2026. Extended on 24 December 2026 with the rules for gender, lasting features and "you", and on 25 December 2026 with the order of the texts about clothing. [ADR 0063](./0063-tracked-outfits.md) adds clothes per person.

## Context

An illustration prompt described one person: the character who led the turn. The description was added to every prompt, also when that person was not in the scene. Everyone else was a bare name, and an image model does not know what a name looks like. The usual clothing was sent even when the story had changed it.

The text model that writes prompts was asked for a comma-separated list of keywords. Current image models follow plain sentences better, and a list loses who does what.

## Decision

**A passage gets a cast list.** It holds up to eight people from the campaign cast: the character who leads the turn, everyone the passage names, then people from just before it. Each has an id from `C1` to `C8`, a name with aliases, and a look with the current clothing and condition. The list is made when the passage is cut and is stored with it in `turn_illustration_segments.illustration_cast`. Retries and regenerated pictures use the stored list.

A name that is also an ordinary word, such as Rose, counts at the start of a sentence too. Character tracking leaves it out there, because it needs evidence. A few words can open a sentence without an article, as in "Rain falls" or "Will you". People with such a name are on the list, and the text model decides. Without a text model they are left out, unless the passage names them more clearly.

A story often calls people by one part of their name. "Marian" counts for Marian Wells when nobody else in the cast has that part.

**The text model answers with ids.** It writes `[C1]` where a description belongs and returns the people that can be seen, each with a short look. Nexus puts the looks into the scene.

- Only ids from the list count. Any other id becomes "another person".
- A missing look, or one that breaks the fiction-only boundary, is replaced by the recorded look.
- **Nobody is just "a person".** Nexus adds the recorded gender to a look that does not say it, as "boy", "woman" or "female elf". When the record has no gender, the pronouns decide. Without either, the word stays "person".
- **Lasting features are complete.** Nexus adds the recorded age, ancestry, build, skin, hair, eyes, marks and face that a look leaves out, as far as the length allows. What the look does say stays, because the passage can have changed it. Clothes are separate from the look: [ADR 0063](./0063-tracked-outfits.md) says how Nexus decides them.
- **"You" and "I" are the leader.** A story calls the character who leads the turn "you" or "I" and hardly ever by name. The cast list says so. When the answer still has "you", "I" or "my" outside of speech, Nexus writes the leader's look there.
- An answer without a list and without ids gets the leader and the people that it names.

**The latest text about clothing decides.** The order is the passage, the earlier passages of the turn, the scene of the previous turn, the recorded clothing and condition, and the usual clothing last. Before, only the passage itself could replace a recorded garment, so a coat that somebody had just hung up came back. The text model does not always keep two people apart: when a second person changes clothes, the character who leads the turn can get the same garment. A sentence in the instruction did not solve that, and neither did the recorded clothes of both people. So Nexus checks for each person whether the record or a sentence of the story gives them the garment ([ADR 0063](./0063-tracked-outfits.md)).

**The answer has its own format.** `illustration-prompt-refinement-v2` adds `characters` to `image_prompt`. Version 1 stays the default for every other reader. A job names version 2 only when its instruction asks for `"characters"`, so an instruction that a user wrote earlier keeps version 1. A direct model that has verified only version 1 also keeps it. A preset is trusted for every version. Version 3 adds the clothes and needs `"wears"` in the instruction.

**Without a text model** the passage is sent, shortened to about 1,500 characters. One line follows for the leader and for each person whom that part names.

**The art style is the first line of the prompt.** Image models give the first words the most weight, and long prompts are cut at the end.

**Reading the cast can fail without stopping a picture.** The column is then null, and the prompt gets the leader's reference as before. Passages from before this decision have a null column too.

This decision replaces the paragraph about campaign illustration sets in [ADR 0023](./0023-structured-character-profiles.md) for passages with a cast list. Pictures of a whole turn still use the leader's reference.

## Consequences

- No check of age and clothing covers the pictures of a passage yet. On 25 December 2026 we decided to build it last, because it would complicate the tests of the other work on clothing. On 26 December 2026 we moved it behind release 1.0 ([issue 477](https://github.com/cmacnichol/infinite-quest-nexus/issues/477)). Until then, only the image provider can block a picture that combines nudity with somebody who may be under 18.
- The stored ids and the list of visible people show whose portrait can go with a request. [ADR 0058](./0058-illustration-reference-photos.md) uses them for that.
- A branch copies the finished prompt with an empty list, because character ids belong to the source campaign. Archives leave the list out. A picture made again after an import gets the leader's reference added to its prompt.
- A player can have the description of one picture written again (`POST /api/v1/illustration-segments/:segmentId/description`). It reads the people, the instructions and the art style of that moment, not the stored ones. The answer goes back to the player as text and nothing is stored: the segment keeps its cast list, and no prompt job is created. The picture request that follows then says `describesPeople`, so that no saved leader's reference is added to a text that already has the looks. It also says `describedPeople`: the character ids of those the text shows, with its words for each. Their portraits are chosen from this list, because the cast list of the segment still has the people and words of the first description. Names come from the campaign, and an id that is not one of its characters is ignored. The image job keeps both in its request metadata, and they are sent again when the player changes the same picture another time.
- Library matching leaves the looks out of the scene it searches for, so two scenes do not match only because the same person is in them.
