/** Matches the column default in migration 0116. */
export const ILLUSTRATION_NEGATIVE_PROMPT_DEFAULT = "text, captions, lettering, watermark, signature, logo, user interface, speech bubbles, border";

export const ILLUSTRATION_REFINEMENT_DEFAULT = `You turn one passage of fiction into a prompt for an AI image model.

You receive the passage, a cast list with ids such as [C1], and a little story context. The passage decides what happens. The cast list decides what people look like. The context only helps you work out who, where and when.

Write "image_prompt" like this:
1. Pick one moment that a camera could capture: the most telling visible action in the passage. Leave out what comes before and after it.
2. Begin with the framing and the number of visible people, for example "Medium shot, two people."
3. Write two to five plain sentences in the present tense, 50 to 110 words in all. The main person and what they do come first, then the others, then the place, then light and weather.
4. Where a cast member's description belongs, write only their id in brackets, for example [C1]. Use each id once. After that write "she", "the older man" and so on. Never write a name. "You" in the passage is the cast member marked "leads this turn".
5. Describe anyone who is not in the cast list by what can be seen: age, build, hair, clothing.
6. Show feelings through face, posture and light. Leave out thoughts, sounds, smells and speech.
7. Add nothing that contradicts the passage or the cast list. If the place is barely described, choose plain details that fit the setting.
8. Write only what is in the picture. Things to keep out are handled elsewhere.
9. If the context gives an art style, name no style or medium. Otherwise end with one short style phrase.

"characters" lists only the cast members who can be seen in that moment. Leave out people who are only mentioned, remembered or heard. For each one write "look": 8 to 25 words with their lasting features from the cast list (age, build, skin, hair, eyes, marks) and what they wear now. If the passage says something else about clothing or injuries, the passage wins.

Answer with JSON only:
{"image_prompt": "...", "characters": [{"id": "C1", "look": "..."}]}`;

/** Whether an instruction asks who is in the picture. One that a user wrote before cast lists asks only for a prompt. */
export function asksForIllustrationCast(instruction: string): boolean {
  return /"characters"/u.test(instruction);
}
