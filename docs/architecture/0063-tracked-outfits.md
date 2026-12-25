# ADR 0063: Tracking records whole outfits, and a picture decides clothes per person

## Status

Accepted on 25 December 2026. Not released yet. The age rule of [issue 477](https://github.com/cmacnichol/infinite-quest-nexus/issues/477) comes first.

## Context

Character tracking hardly ever recorded current clothing. A model had to copy the complete outfit from one quote, but a story says "you hang up your cloak". The rules knew garments only from a fixed list of words, "you" was not explained to the model, and a sentence with "she" was refused for everyone except the character who leads the turn. On the paragraphs of the test set, the rules `sentence_v2` got 1 of 31 true changes right.

Pictures had two more problems. A recorded outfit was shown as current even when tracking had not read the turns since. And when one person changed clothes in a turn, a small text model gave the new garment to another person as well. Tracking cannot help there, because it reads a turn only after it is written. The cast list already had the clothes of both people in the measured scene, and the model still mixed them up.

## Decision

**The fact policy `outfit_v3` asks what came and went.** Each character in the answer has `clothing`: the items that they put on or wear, the items that they took off, and whether everything changed. Each item has its own quote. The request says who "you" is and what each known person wears. The older policies and their prompts and schemas stay as they are, and a job keeps the policy it was frozen with.

**Nexus builds the outfit.** It checks each garment against its sentence: who wears it, and whether it happens at all. Plans, conditions, memories, speech, questions and negations do not count. There is no list of garment words any more. The new outfit is the old one without what came off and with what came on, stored as one text in `state.clothing`. The field, its history and its archives do not change.

- It starts from the recorded clothing, or else from the usual clothing of the profile.
- **It never guesses.** When something came off that the outfit does not have, or a reported garment is refused, the receipt lists the person in `validationSummary.unclearOutfits`.
- A person who needs a review gets clothing only when the story describes a complete change. What somebody unknown wore before is not known.
- One fact that is copied wrongly is lost by itself. Before, it took the whole person with it.

**The cast list says how reliable the clothes are.** `wears now` means that tracking has read every turn since under these rules and none left the outfit unclear, or that the player wrote it. `wore last` can be out of date, and `usually wears` is from the profile. A picture of a turn starts from what people wore before that turn, and the text of the turn says what changes in it.

**The answer for a picture lists changes with quotes.** `illustration-prompt-refinement-v3` has `clothing` (who put on and took off what, with the sentence), `image_prompt`, and `characters` with a look without clothes and `wears`. Nexus applies the changes per person in the order of the story, with the same check as tracking. A change under the wrong name goes to the person whom the sentence is about. Without a confirmed change, a garment in `wears` needs the record of that person or a sentence about them. Nexus then writes the clothes behind the look.

**All earlier passages of the turn go with the request**, up to 2,400 characters. Before, only the passage just before was sent, so a change at the start of a long turn was lost.

## Consequences

- **Rollback boundary.** An older version leaves tracking jobs with `outfit_v3` waiting. Finish or cancel them before a rollback. Recorded outfits are ordinary observations, and an older version reads them. There is no migration.
- **Direct models need new evidence.** Tracking falls back to `sentence_v2` and then `strict`, and pictures to version 2 and then 1, for a model that has verified only older formats. The clothes from the record are then added to a look that has none.
- An instruction for pictures that a user edited has no `"wears"`. It keeps the older format and the older behaviour, and it still gets the labels of the cast list.
- A character from the world who appears for the first time has no outfit to start from. The first turn records only what it says.
- Turns that tracking has already read are not read again. An existing campaign gets `wears now` only after its next recorded change, or after the player writes the clothing.
- The rules know English only, like the other fact rules.
- The check has no opinion about age. That stays with issue 477.

The rules are measured on `tests/fixtures/cast-facts/outfit-v3.v1.json`, and `tests/unit/cast-fact-evaluation.test.ts` fails when a later change passes the limits.

See [ADR 0057](./0057-illustration-cast-list.md) for the cast list, and [Clothes that tracking follows](../runbooks/campaign-cast.md#clothes-that-tracking-follows) for operation.
