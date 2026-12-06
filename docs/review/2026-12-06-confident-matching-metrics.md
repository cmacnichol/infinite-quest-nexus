# Confident matching metrics (2026-12-06)

This report compares the three identity policies on one set of labelled cases. It supports [ADR 0048](../architecture/0048-confident-character-matching.md), which measures name-part matching and does not gate it (D-R8).

**It measures the rules, not the provider.** Every case is one invented turn, and the model output in it is hand-written. Several cases hold a mistake a model might make, such as the wrong character id. The counts say what the rules do with that output. They do not say how often a real model makes the mistake, and the rates are not a forecast for a real campaign.

- **Cases:** 63 turns with 64 identities in `tests/fixtures/cast-matching/confident-v3.v1.json`. They cover exact names, Learned aliases, name parts, shared surnames, honorifics, role and kinship phrases, names that are ordinary words, world-only namesakes, the Starting Character and pronouns. Hard cases are over-represented on purpose.
- **Expected outcome:** what a careful reader wants. It was written before the first run and not changed to fit a result. The 16 cases where `confident_v3` differs are marked `knownWrong` with a reason and count in the metrics.
- **Same output for every policy:** the output follows the `confident_v3` prompt. The older policies would receive output from their own prompts, so their rows show only what their rules do with it.
- **Not covered:** observations, dismissals, historical names, several chunks, and the second check against today's cast at publication.
- **Wrong attachment:** the passage was attached to a person when the reader wants anything else, including a review item.

Run it again with `pnpm tsx scripts/report-cast-matching.ts`. `tests/unit/cast-matching-fixtures.test.ts` checks each `confident_v3` outcome; no test sets a limit on the metrics.

## Result

| Policy | Turns | Attached | Wrong attachments | Review items | Review items per turn | Filtered | Created |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `strict` | 63 | 2 | 0 | 47 | 0.75 | 1 | 14 |
| `unique_name` | 63 | 16 | 3 | 32 | 0.51 | 1 | 15 |
| `confident_v3` | 63 | 27 | 5 | 22 | 0.35 | 5 | 10 |

Wrong attachments under `strict`: none.

Wrong attachments under `unique_name`:

- `exact_name/second-person-with-the-same-name`: wanted `review`, got `attach:mara`.
- `ordinary_word/single-word-name-used-as-the-word`: wanted `review`, got `attach:grace`.
- `world_namesake/exact-name-shared-with-a-world-only-character`: wanted `review`, got `attach:mara`.

Wrong attachments under `confident_v3`:

- `exact_name/second-person-with-the-same-name`: wanted `review`, got `attach:mara`. The model gave the known Mara's id to a stranger. An exact name of one person is enough for the rules; they do not read "also called".
- `learned_alias/taught-phrase-about-someone-else`: wanted `review`, got `attach:aldous`. The taught phrase depends on who speaks to whom, and the rules treat it as a full name. The user can undo the match or forget the alias.
- `name_part/stranger-with-the-surname`: wanted `review`, got `attach:aldous`. The model gave Aldous's id to a stranger. The surname stands alone and is unique in the campaign, and the rules do not read "no kin of".
- `ordinary_word/single-word-name-used-as-the-word`: wanted `review`, got `attach:grace`. The model read the word as a name. The ordinary-word check covers name parts and text mentions, not exact names.
- `world_namesake/exact-name-shared-with-a-world-only-character`: wanted `review`, got `attach:mara`. World-only names make a name part ambiguous, not an exact name of a Cast member (ADR 0041, kept on purpose).

Other differences from the careful reader under `confident_v3`:

- `exact_name/full-name-model-omits-the-id`: wanted `attach:aldous`, got `review`. Too cautious: the rules check the model's id and never add one, except for a historical name.
- `exact_name/named-in-a-hypothetical`: wanted `attach:aldous`, got `review`. Too cautious: identity evidence in a paragraph with "if" always goes to review.
- `name_part/stranger-with-the-surname-model-sees-it`: wanted `create`, got `review`. Too cautious: a bare name that is part of a known name is never created without a question.
- `name_part/full-name-then-surname-two-results` (part): wanted `attach:aldous`, got `review`. Too cautious: a name part is held when the model also reports the same person separately.
- `name_part/two-letter-first-name`: wanted `attach:bo`, got `review`. Too cautious: name parts need three letters.
- `name_part/street-with-the-surname`: wanted `attach:aldous`, got `review`. Too cautious: "Vane Street" counts as a longer name that holds the part.
- `honorific/own-title`: wanted `attach:aldous`, got `review`. Too cautious: a title with a surname often means a relative, so it needs an alias.
- `role_or_kinship/role-outside-the-list`: wanted `filter`, got `create`. The role list is closed and does not hold "ferryman", so a new Cast member is created.
- `role_or_kinship/group`: wanted `filter`, got `create`. The group check knows "villagers" only without an article, so a new Cast member is created.
- `ordinary_word/surname-at-sentence-start`: wanted `attach:will`, got `review`. Too cautious: "Hunter" is also a word, and its only use opens the sentence.
- `pronoun/unknown-person`: wanted `review`, got `create`. The prompt asks for named people. If the model reports a bare pronoun anyway, no policy stops a new Cast member called "She".

## Reading

- `confident_v3` attaches 27 identities and `unique_name` 16. Review items per turn fall from 0.51 to 0.35.
- It makes five wrong attachments and `unique_name` makes three of the same. The two new ones come from a Learned alias and a name part.
- In three of the five the narration shows the difference ("also called", "no kin of", who speaks to whom), but the rules compare names and do not read meaning. In one, an ordinary word is read as a name. In the last, the passage cannot tell the two Maras apart, and only the world roster shows that there are two.
- In a campaign, each of these would be listed in the matches feed and could be undone.
- Three differences create a character nobody wants: a role outside the fixed list ("the ferryman"), a group with an article ("the villagers") and a bare pronoun. `strict` and `unique_name` do the same.
- The other eight are extra review items, which is the safe direction.
