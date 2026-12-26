# ADR 0063: Tracking records whole outfits, and a picture decides clothes per person

## Status

Accepted on 25 December 2026. Not released yet. The age rule of [issue 477](https://github.com/cmacnichol/infinite-quest-nexus/issues/477) comes after release 1.0.

## Context

Character tracking hardly ever recorded current clothing. A model had to copy the complete outfit from one quote, but a story says "you hang up your cloak". The rules knew garments only from a fixed list of words, "you" was not explained to the model, and a sentence with "she" was refused for everyone except the character who leads the turn. On the paragraphs of the test set, the rules `sentence_v2` got 1 of 31 true changes right.

Pictures had two more problems. A recorded outfit was shown as current even when tracking had not read the turns since. And when one person changed clothes in a turn, a small text model gave the new garment to another person as well. Tracking cannot help there, because it reads a turn only after it is written. The cast list already had the clothes of both people in the measured scene, and the model still mixed them up.

## Decision

**The fact policy `outfit_v3` asks what came and went.** Each character in the answer has `outfit`: the items that they took off, the items that they put on or wear, and whether these are other clothes as a whole. Each item has its own quote. A frozen request sorts its fields by name, and a server that enforces the format makes the model write them in that order. The names are chosen so that the clothes come after the person, and `whole` after the garments. With the first names, `clothing` and `change`, a model had to say "some" before it had looked for a garment, and then left the lists empty. The answer has an entry for every known person whom the narration mentions, also when there is nothing to report. Without that rule a 31B model often stopped after the first person: over four readings of eight turns it named 61 of 84 clothing changes, and with it 79. (A general reminder to look for every change gave 64. A reminder with an example that resembled the test gave 76, so keep examples in the instruction away from the texts that measure it.) The request says who "you" is and what each known person wears. The older policies and their prompts and schemas stay as they are, and a job keeps the policy it was frozen with.

**Nexus builds the outfit.** It checks each garment against the turn: who wears it, and whether it happens at all. Plans, conditions, memories, speech, questions and negations do not count. There is no list of garment words any more. The new outfit is the old one without what came off and with what came on, stored as one text in `state.clothing`. The field, its history and its archives do not change.

**The check looks for what speaks against the answer** (`packages/domain/src/cast-garment-policy.ts`). It has three results:

- The text names the person, or a pronoun can only mean them. The garment counts.
- The text does not say whom it means, as in "Mara looks at Elena. She buttons her cardigan." Nothing speaks for somebody else, so tracking trusts the model. Pictures do not count this as evidence, because there the answer itself often mixes people up.
- Something speaks against it: another person, somebody without a name, a garment that is only carried or lies somewhere, or something that did not happen. The garment does not count.

It reads the whole turn and not only the quoted sentence. A story takes a cardigan from a chair in one paragraph and says "she pulls it over her shoulders" in the next. "When Mara comes back, the overalls are gone" is something that happened, and only "if" and similar words leave it open.

The model also quotes a sentence for the person. When that sentence names somebody only next to a condition, as in "before Tom steps inside", another sentence of the turn that plainly names them will do. A quote with only "she" gets no such help, unless its own paragraph says who that is.

**The last word of the turn counts.** When a garment is in both lists, the later sentence decides. A coat that somebody puts on and takes off again in one turn was not worn before and is not worn after it. Only a sentence that shows the garment coming off can cancel it: a plan, or the coat of another person, cannot. Another person can take off what the turn put on somebody: "Tom removes the hat", after he put it on your head. The new garment is then recorded, and the person is listed as unclear. Stories also change the name of a garment: "the coat" can be the raincoat of the outfit, unless the colours differ or it is "a dry coat". A new gown, dress, costume or uniform takes the place of the overalls, shirt and trousers of the outfit, unless the sentence says that it goes over something. "Peels off the heavy, waxed fabric" is the coat or cloak, when the person wears only one. Models also leave out what comes off when the same sentence names the new garment ("the cloak is gone, replaced by a red jacket"), and Nexus reads that itself.

**The quote says where it is from.** In our tests, a model on a compatible server garbled the id of a paragraph even with an enforced format, and copied the quote exactly. When only one paragraph has these words, Nexus uses that one. It also accepts a quote that differs only in the case of its first letter, and records the words of the story.

- It starts from the recorded clothing, or else from the usual clothing of the profile.
- **It never guesses.** When something came off that the outfit does not have, or a reported garment is refused, the receipt lists the person in `validationSummary.unclearOutfits`.
- A person who needs a review gets clothing only when the story describes a complete change. What somebody unknown wore before is not known.
- One fact that is copied wrongly is lost by itself. Before, it took the whole person with it.

**The cast list says how reliable the clothes are.** `wears now` means that tracking has read every turn since under these rules and none left the outfit unclear, or that the player wrote it. `wore last` can be out of date, and `usually wears` is from the profile. A picture of a turn starts from what people wore before that turn, and the text of the turn says what changes in it.

**Nexus decides per person what a picture shows.** In `illustration-prompt-refinement-v3` each visible person has a `look` without clothes, and `wears`: everything that they wear in that moment. A model finds the garments well, but often gives them to the wrong person or keeps one that came off. So Nexus compares every garment in the answer with the sentences about each person, by the rules of tracking:

- A sentence that puts a garment on somebody gives it to them, also when the answer gave it to somebody else.
- The last sentence about a garment decides. A recorded garment comes off when a sentence says so with a common verb ("takes off", "hangs up", "leaves"), or when the answer leaves it out and a sentence is about it.
- When a sentence says that somebody changes into other clothes, nothing of the old outfit stays. A new gown, suit or uniform replaces what the answer leaves out.
- A garment without a sentence needs the record of this person. Somebody without a record may get plain clothes that fit the setting, but not those of another person. When the story takes off the recorded clothes and only boots or nothing remain, the prompt also says "plain clothes". Without that, an image model could draw the person undressed.
- When the prompt says "two people" and two people have their place in it, nobody else is added from the list. Models also list people who have left the scene.
- Sometimes Nexus cannot tell whom a sentence means. Then the answer stands when it gives the garment to one person only, and neither a record nor a sentence speaks for somebody else. A larger model is usually right by itself, and the check must not make its answer worse.

Nexus then writes the clothes behind the look.

**The answer does not list the changes.** We tried a list of who put on and took off what, each with its sentence, and a short note for each person. Neither made the result better than the check alone, and both made answers longer.

**All earlier passages of the turn go with the request**, up to 2,400 characters. Before, only the passage just before was sent, so a change at the start of a long turn was lost.

## Consequences

- **Rollback boundary.** An older version leaves tracking jobs with `outfit_v3` waiting. Finish or cancel them before a rollback. Also clear failed turns whose reason is `runaway_output`: an older version does not know that reason and cannot show the tracking status. Recorded outfits are ordinary observations, and an older version reads them. There is no migration.
- **Direct models need new evidence.** Tracking falls back to `sentence_v2` and then `strict`, and pictures to version 2 and then 1, for a model that has verified only older formats. The clothes from the record are then added to a look that has none. A look that names clothes keeps them.
- An instruction for pictures that a user edited has no `"wears"`. It keeps the older format and the older behaviour, and it still gets the labels of the cast list.
- A character from the world who appears for the first time has no outfit to start from. The first turn records only what it says.
- **A turn that is read late does not change the outfits after it.** Tracking can miss a turn, for example while Nexus still checks the model, and read it when a later turn is already recorded. The outfit of the later turn then stays as it is, and the next change starts from it.
- Turns that tracking has already read are not read again. An existing campaign gets `wears now` only after its next recorded change, or after the player writes the clothing.
- **A small model can repeat the entries of a list without end.** We saw it with two models of the Gemma 4 family, on a route without an enforced format, in a list of changes and in the list of people. When somebody is listed twice, the first entry counts. On a compatible server with streaming, Nexus ends the request as soon as three entries of the list of people came again, and otherwise the output limit ends it: 4,096 tokens there, and 8,192 for other providers. The models write the prompt before the list, so Nexus uses the finished start of such an answer: the complete prompt and the first entry of each person. The log has `illustration_prompt_start_used`. 295 normal picture prompts needed 357 tokens at most.
- **A small model can also stop writing text and still generate tokens.** On the route without an enforced format, 8 of 79 requests to the 26B model of that family gave no answer within five minutes, and none of 91 to the 31B model. Three of those answers are recorded in full: the model broke its own JSON early and then went on to 25,000 tokens, with fewer than 1,400 characters of text. An enforced format does not prevent it: on the review instance 5 of 125 real tracking requests to the 26B model ran to a limit of 4,096 tokens (4%), against 7 of 75 of the same requests without the format (9%, a difference that chance can explain). The text of the five was not kept. Four more answers needed 2,200 to 3,000 tokens for one or two sentences, and the one that could be read had the same fact 20 times, which is the largest list `sentence_v2` allows. `outfit_v3` therefore allows 12 facts for one person: real stories needed at most 7, and a first description can fill the eleven appearance fields. That makes a repeated list shorter, but it does not prevent the fault. Anthropic's schema output has no list limits, so Nexus refuses an answer with more than 12 facts for one person there and asks again. A tracking request on a compatible server now has a limit of 4,096 tokens, and Nexus recognises both faults (`packages/story-engine/src/runaway-answer.ts`): most tokens gave no text, or the text ends in one passage at least three times, also when the model has just begun the next list. Such an answer is asked for again and not in halves, because its text is not too long. Three of them make the Characters page name the model. Nexus does not switch the model by itself: the turn is read anyway, and a short check would pass most of the time.
- The rules know English only, like the other fact rules.
- The check has no opinion about age. That stays with issue 477.

The rules are measured on `tests/fixtures/cast-facts/outfit-v3.v1.json`, and `tests/unit/cast-fact-evaluation.test.ts` fails when a later change passes the limits.

See [ADR 0057](./0057-illustration-cast-list.md) for the cast list, and [Clothes that tracking follows](../runbooks/campaign-cast.md#clothes-that-tracking-follows) for operation.
