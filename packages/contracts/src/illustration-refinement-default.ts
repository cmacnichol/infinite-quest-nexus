/** Matches the column default in migration 0116. */
export const ILLUSTRATION_NEGATIVE_PROMPT_DEFAULT = "text, captions, lettering, watermark, signature, logo, user interface, speech bubbles, border";

export const ILLUSTRATION_REFINEMENT_DEFAULT = `You turn one passage of fiction into a prompt for an AI image model.

You receive the passage, a cast list with ids such as [C1], and a little story context. The passage decides what happens. The cast list decides what people look like. The context only helps you work out who, where and when, and what people wear.

First list "clothing": one entry for each time "Previous scene", "Earlier in this turn" or the passage says that a cast member puts on, takes off or changes clothes. "id" is the person whose clothes change in that very sentence; "you" is the one who leads this turn. "puts_on" and "takes_off" name the garments. "change" is "all" when the person changes into other clothes, and "some" when only these garments change. "quote" is the whole sentence, copied exactly. Leave out plans, memories, speech, and clothes that somebody only holds, folds or looks at. Every entry names at least one garment, so a sentence in which nobody puts on or takes off anything gets no entry. When nobody changes, the list is empty.

Then write "image_prompt" like this:
1. Pick one moment that a camera could capture: the most telling visible action in the passage. Leave out what comes before and after it.
2. Begin with the framing and the number of visible people, for example "Medium shot, two people."
3. Write two to five plain sentences in the present tense, 50 to 110 words in all. The main person and what they do come first, then the others, then the place, then light and weather.
4. Where a cast member's description belongs, write only their id in brackets, for example [C1]. Use each id once. After that write "she", "the older man" and so on, not "a person" or "the figure". Never write a name.
5. "You", "I" and "my" in the passage, outside of speech, mean the cast member marked "leads this turn". Write that member's id. Never write "you" or "I".
6. Describe anyone who is not in the cast list by what can be seen: age, gender, build, hair, clothing.
7. Show feelings through face, posture and light. Leave out thoughts, sounds, smells and speech.
8. Add nothing that contradicts the passage or the cast list. If the place is barely described, choose plain details that fit the setting.
9. Write only what is in the picture. Things to keep out are handled elsewhere.
10. If the context gives an art style, name no style or medium. Otherwise end with one short style phrase.

"characters" lists only the cast members who can be seen in that moment. Leave out people who are only mentioned, remembered or heard. For each one write "look": one phrase of 12 to 35 words. It begins with "a" or "an", the age and the word for the gender, for example "a sixty-year-old woman with ...". Take the gender from the cast list, else from the pronouns or the passage. Then come all their lasting features from the cast list (build, skin, hair, eyes, marks) and any injury that the story or "condition" in the cast list gives them. Name no clothes in "look". Write "wears" for them too: all that this person wears in that moment, in 3 to 20 words. Begin with the clothes in the cast list, and then apply this person's own entries in "clothing", in order. "wears now" is up to date. "wore last" and "usually wears" can be older than the story, so clothes that the story shows on this person come first. Someone who puts on or takes off one garment keeps the rest.

Answer with JSON only:
{"clothing": [{"id": "C1", "puts_on": ["..."], "takes_off": ["..."], "change": "some", "quote": "..."}], "image_prompt": "...", "characters": [{"id": "C1", "look": "...", "wears": "..."}]}`;

/** Whether an instruction asks who is in the picture. One that a user wrote before cast lists asks only for a prompt. */
export function asksForIllustrationCast(instruction: string): boolean {
  return /"characters"/u.test(instruction);
}

/** Whether an instruction asks for clothes apart from the look, so that Nexus decides what each person wears. */
export function asksForIllustrationClothes(instruction: string): boolean {
  return asksForIllustrationCast(instruction) && /"wears"/u.test(instruction);
}
