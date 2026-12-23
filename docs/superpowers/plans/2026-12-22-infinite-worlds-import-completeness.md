# Infinite Worlds Import Completeness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Importing an Infinite Worlds world JSON takes in everything the file holds. The result is a complete world whose characters are filled in from the source, or are plainly marked as needing expansion.

**Architecture:**
- **Mapping.** The converter in `packages/domain` stays deterministic: no AI and no network. It fills character profiles from the description and the portrait details, and it fits every value to the world schema so an import cannot succeed and then block campaign creation.
- **Original file.** The export is stored with the world as `sourceMaterial`, a field that every archive type already carries. Whatever the world cannot use is still there.
- **Completeness.** One pure function says what each character lacks. It is derived on every read and never stored.
- **Preview.** The preview names what was used, what was only kept, what was not recognised, and which characters need work.
- **AI and images** come later, each as a separate, reviewed step after the import.

**Tech Stack:** TypeScript ESM, Zod v4 contracts, PostgreSQL, Fastify routes, Vitest unit and integration suites, Playwright, VitePress docs.

**Status:** Release 1 is implemented on `feat/infinite-worlds-import-completeness`. Releases 2 and 3 have not started and need approval.

**Release 1 differs from the text below in these points:**

- `source.original` is `whole`, `unused_parts` or `none`. It replaces `originalKept`, which could not say that only part of the file was stored.
- The field table is in `packages/contracts/src/infinite-worlds-source.ts`, because the import and both editors use it. The reader and the view of the original are in `apps/shared-ui/world/infinite-worlds-original.ts`, not in `client-core`.
- Task 6 changes five places, not four. `import-repository.ts` also rebuilds a stored preview from a list of fields.
- Release 1 only detects a narration instruction (`asksForOtherNarration`). `splitNarrationInstructions` belongs to Task 15.
- An export without `authorStyle` gets an empty tone. The importer no longer writes a tone of its own.
- A character with only unsorted notes no longer counts as *Only a name so far*, because those notes reach the story.
- The campaign setup view reads a character's role and background from `profile.story`. It read a path that does not exist, so the summary was empty once the description moved.
- Not done from Task 8, Step 3: no turn was played with a real text provider.

**Found during Release 1, not fixed here:** a story TXT attached to an imported world makes a campaign without a selected character. `previewStoryText` in `portable-import-export-composition.ts` does not pass `normalizedCampaign`, so the commit stores no character and no snapshot. The unchanged base commit does the same.

## Releases

| Release | Result | AI calls | Network | Migration | Rollback boundary |
| --- | --- | --- | --- | --- | --- |
| **1. Faithful import** | Profiles filled in, nothing lost, gaps marked, honest preview | None | None | None | None |
| **2. Assisted expansion** | Sort details for every marked character; propose the supporting characters the text names | On request, reviewed | Text provider only | None expected | Possible, see Task 9 |
| **3. Pictures and play** | Portraits, cover, art style, endings that fire once, narration and companion choices | None | Image download, with consent | None | Yes, see Tasks 13 and 14 |

Each release is useful alone. Release 1 is specified task by task. Releases 2 and 3 are specified to task level and get their own detailed plan when they start.

## What the review found

Checked on 2026-12-22 against `origin/main` at `dd9eccb9`, with a real version 2.6 export that is **not** in this repository.

**Lost today**
- Portrait details (appearance, clothing), although they are the most structured character facts in the file.
- Design notes, art style, portraits, cover, and the file's own version.
- Any top-level field the converter does not know. It is dropped without a word: `worldProjection` always returns `warnings: []`.

**Wrong today**
- No character gets a `profile`. Each description lands in `characterText` with the name repeated in front.
- A character with only a name gets its own name as guidance, so readiness and publish checks see nothing wrong.
- An empty tracked-item list adds the literal text `Initial tracked item values []`.
- Genre falls back to `Imported Infinite Worlds adventure`, and that text reaches the prompts.

**Breaks today**

| Source value | Result |
| --- | --- |
| Name or title above 200 characters, or author style above 2,000 | The import fails |
| Ending text or condition above 4,000 characters | The import succeeds, then no campaign can be created |
| More than 200 triggers, or a trigger name above 300 characters | The same |
| Trigger conditions or effects written as objects | Raw JSON in the rule |

**One trap for the fix:** `characterNarrativeContext` and `characterFictionAuthority` use only `profile` once one exists. A profile that holds appearance alone removes the description from the story. The description must move into the profile in the same change.

## Decisions for the user

Work can start on the defaults. Only decision 1 affects Release 1.

1. **Keep the whole original file with the world?** Default: **yes**. Anyone who receives an exported copy of the world can then read the design notes. The alternative keeps only the fields the world uses.
2. **Narration that conflicts with Infinite Quest.** The story contract asks for second person (`packages/contracts/src/story-prompt.ts`), and an export can demand first person. Default: Release 1 keeps the instruction and warns. Release 3 adds a choice to set it aside.
3. **Playable characters the player does not choose.** Default: they stay out of the story, as today. Release 3 adds an import choice that also lets them join the starting cast.
4. **Downloading pictures.** Default: **off until the user asks**, after the import. A download shows this server's address to the image host.
5. **Endings.** Default: victory and defeat text appears once and the campaign stays open.

**Also needed from the user:** an export that contains triggers, tracked items or non-player characters. The reviewed file has none, and no public description of the format was found. Until then, those shapes are handled by general rules and are not claimed as supported.

## Rulings made while planning

1. **The original goes in `sourceMaterial`, not in a new field.**
   - **Why:** World JSON, Campaign Archive and System Archive already carry it. `projectWorldContent` exports a fixed list, so notes put in `defaults` or a new `world` key would vanish from a System Archive.
   - **Checked:** the real export validates with empty `acceptedFacts` and `fieldEvidence`, and parses back to an identical object.
   - **Cost:** the field was described as reviewed evidence. ADR 0055 widens that meaning. Its limit is 200,000 code points and 1 MiB.
2. **The original is never sent to a story model.** No prompt builder reads `sourceMaterial` today. A test keeps it that way, because design notes often contain spoilers.
3. **The description moves to `profile.story.background`, and `characterText` becomes empty.**
   - **Why:** two copies would drift apart after the first edit, and only the profile reaches the story.
   - **Checked:** a profile with only a background gives no readiness or publish warning.
   - **Limit:** `background` holds 20,000 characters. A longer description goes whole into `unclassifiedNotes`, which also reaches the story.
4. **Text is placed, not interpreted.** `Male, age 30` inside a description stays there. Only the portrait line, which has a fixed form, is split into fields. A line that does not match goes whole into `otherVisualDetails`.
5. **Pose, setting and picture genre are not character facts.** They stay in the original. In a profile they would appear in every picture of that character.
6. **Pronouns are never derived from a gender word.** They stay empty.
7. **`Name (Other Name)` keeps the source name and adds both parts as aliases.** Text such as `(age 12)` or `(female)` is ignored. Aliases feed character tracking, so parts under three characters are skipped.
8. **Completeness covers four sections:** background, personality, motivation, appearance. Relationships are optional. The levels are **Complete**, **Needs expansion** and **Name only**.
9. **Completeness applies to every world, not only imported ones,** and it never blocks publishing or a campaign. One rule is easier to trust than two.
10. **Shortened text is always reported,** and the full text stays in the original. If the original was itself too large to keep, the warning says that the rest of the text is lost.
11. **Re-importing makes a new world.** The duplicate check hashes the converted content, so worlds imported earlier are not updated. Editing one in place is out of scope.
12. **Exports without `possibleCharacters` are unchanged.** They still go to the text conversion, and an empty roster is still refused.

## Where each field goes

`Kept` means stored in the original and shown in the world editor, but not used by stories. The preview never lists empty values, `false`, or empty lists.

| Source field | Today | After this plan | Release |
| --- | --- | --- | --- |
| `title` | Title; fails above 200 | Title, fitted | 1 |
| `description`, `objective` | Premise | Premise | – |
| `background` | Background story | Background story | – |
| `instructions`, `summaryRequest`, `instructionBlocks` | Rules | Rules, with a narration warning | 1 |
| `authorStyle` | Tone; fails above 2,000 | Tone, fitted; the full text also goes to rules when it does not fit | 1 |
| `firstInput` | First action | First action | – |
| `imagePromptDetails.illustrGenre` | Lost | Genre, before the keyword guess | 1 |
| `possibleCharacters[].name` | Name; fails above 200 | Name, fitted, with aliases | 1 |
| `possibleCharacters[].description` | `characterText` | `profile.story.background` | 1 |
| `…portraitPromptDetails.illustrAppearance` | Lost | Age, gender presentation, eyes, hair, skin, other details | 1 |
| `…portraitPromptDetails.illustrClothes` | Lost | `profile.appearance.clothing` | 1 |
| `…portraitPromptDetails` (other) | Lost | Kept | 1 |
| `…skills` | RPG stats | RPG stats | – |
| `…initialTrackedItemValues` | Trackers, plus stray text | Trackers | 1 |
| `…characterId` | Lost | Kept | 1 |
| `triggerEvents` | Event rules, some as raw JSON | Readable event rules, fitted | 1 |
| `victoryCondition`, `defeatCondition` | Event rules that can fire again | Fitted; fire once in Release 3 | 1, 3 |
| `designNotes`, `version`, `schemaVersion` | Lost | Kept | 1 |
| `contentWarnings`, `mature`, `nsfw` | Lost | Kept | 1 |
| `imageStyle`, `illustrationStyle*` | Lost | Kept, then the world's art style | 1, 3 |
| `imageStyle*Pre`, `imageStyle*Post`, `imageStylePromptRewriting`, `imageStyleFilters`, `imageModel` | Lost | Kept. They are written for one image model and exceed the 500-character art style | 1 |
| `portrait*`, `fullSizePortrait*` | Lost | Kept, then character photos | 1, 3 |
| `previewImage*`, `fullSizePreviewImage*` | Lost | Kept, then the world cover | 1, 3 |
| `favorite`, `permissionsOnceShared`, `allow*`, `autoAdvanceVersion`, `current*Index`, `skills` (list) | Lost | Kept, not listed in the preview | 1 |
| `conditions` | Lost | Kept and named in the preview. Its meaning is not known: the list is empty in the reviewed file | 1 |
| `recommendedAIModel`, `enableAISpecificInstructionBlocks` | Lost | Kept | 1 |
| Anything else | Lost without a word | Kept and named in the preview as not recognised | 1 |

## Global Constraints

- **ADR 0027 stands.** The import must not invent, discard or reshape authored material. Release 1 calls no provider. In Release 2 the user reviews every change before it is saved.
- **Imported text is untrusted.** Treat it as data. Render it with `textContent` only. Never follow a URL from it in Releases 1 and 2.
- **No private exports in the repository.** Tests use the invented fixture from Task 1. Do not copy names or text from a user's file into tests, docs, commits or this plan.
- **Limits** (`packages/contracts/src/world-library.ts`, `generation.ts`): name and title 200; tone and genre 2,000; profile text 20,000; short appearance fields 2,000; trigger label 300, condition and effect 4,000; 200 event rules.
- **No feature gate for Release 1.** It changes new imports only.
- **Migrations:** none planned. `0166` was the last on 2026-12-22; take the next free number if that changes.
- **ADR:** `0055` was the next free number on 2026-12-22.
- **Out of scope:** character appearance in illustration prompts for the wider cast, which has its own plan; the Infinite Worlds TXT imports; the unused `infinite_worlds_conversion` prompts.
- **Work in a worktree:** `git worktree add .claude/worktrees/iw-import-r1 origin/main`. Other sessions use the main checkout.
- **Commands:**
  - Unit: `pnpm vitest run <files>`.
  - Integration: set `INFINITEQUEST_TEST_DATABASE_URL`, then `pnpm vitest run --config vitest.integration.config.ts <files>`.
  - Browser: `pnpm test:e2e <file>`.
  - Types: `pnpm check`. Docs: `pnpm --dir docs build`.

## Rollback boundary

**Release 1 has none.** Profiles and `sourceMaterial` are already valid in the current schema, and an older binary reads worlds made by the new one. New preview fields are optional, because a preview staged before a deployment can be read after it.

**Release 3 has two.** `systemWorldContentSchema` and `systemEventTriggerSchema` are strict. A System Archive that carries the new art style or fire-once key is refused by an older binary. Both keys are written only when they are set, so other archives keep their bytes.

## Review Focus

1. **A character whose portrait details are present and whose description is empty.** It must be marked Needs expansion, not Complete (Tasks 3 and 4).
2. **A 4,500-character ending, and 201 triggers with both endings.** A campaign can be created, and both endings survive the cut (Task 2).
3. **A key that looks like a credential inside the export.** It must not reach `sourceMaterial`. The stored file is one long string, so the existing key filters cannot see into it (Task 5).
4. **An export of 300,000 characters.** The import succeeds, and the preview says what was not kept (Task 5).
5. **A preview staged by the previous binary and committed by the new one, and the reverse** (Task 6).
6. **Design notes that contain a unique marker.** The marker never appears in a story, choice, tracking or illustration request (Task 5).
7. **Two exports that differ only in a field nobody uses, such as `favorite`.** They were duplicates before and are now two worlds, because the original is part of the content. This is accepted and documented (Task 8).
8. **Markup in a character name or an unknown field name.** The preview shows it as text (Task 6).

## File structure

| File | Responsibility |
| --- | --- |
| Create `tests/fixtures/infinite-worlds-export.json` | Invented version 2.6 export with every known field |
| Create `packages/domain/src/infinite-worlds-mapping.ts` | Field table, fitting, portrait line, aliases, narration check |
| Create `packages/domain/src/infinite-worlds-original.ts` | Redact and store the original file |
| Modify `packages/domain/src/infinite-worlds.ts` | Use the mapping; return a world and a report |
| Create `packages/contracts/src/character-completeness.ts` | The completeness rule, for server and clients |
| Create `packages/contracts/src/sensitive-keys.ts` | One credential-key list for the import and the repository |
| Modify `packages/client-core/src/characters/world-roster.ts` | Thin-character check follows the completeness rule |
| Create `packages/client-core/src/infinite-worlds-original.ts` | Read the kept fields for display |
| Modify `packages/application/src/imports/types.ts`, `http-compatibility.ts` | Preview fields |
| Modify `packages/database/src/import-repository.ts` | Validate the optional preview fields |
| Modify `services/runtime/src/portable-import-export-composition.ts` | Fill the preview |
| Modify `apps/web/src/nexus.js`, `apps/web/src/character-editor/world-roster-lists.ts` | Preview, roster label, original file |
| Modify `apps/web-next/src/world-editor-page.ts`, `character-workspace-model.ts` | Roster label, original file |
| Create `docs/architecture/0055-infinite-worlds-original-source.md` | The decision |

---

# Release 1: Faithful import

### Task 1: An invented export that covers every field

**Files:**
- Create: `tests/fixtures/infinite-worlds-export.json`
- Modify: `tests/unit/infinite-worlds-import.test.ts`

- [x] **Step 1: Write the fixture.** Invent a small world, for example a canal town called *The Lantern Canal*. Give it every field in the table above, in the same shape: `schemaVersion: 2.6`, both conditions as `{ condition, text, alreadyFired }`, `skills` as an array at the top and as an object on each character. Use `https://images.example.test/…` for pictures. Include:
  - *Mira Vale*, with a description and a full portrait line;
  - *Tobin Reed (Ferryman)*, for the alias rule;
  - *Ansel*, with a name and nothing else;
  - one paragraph of instructions that asks for first-person narration;
  - design notes that contain the marker `DESIGN-NOTE-MARKER`;
  - one unknown top-level field, `harbourBells`.
- [x] **Step 2: Add a test that the converter accepts the fixture** and that `worldImportRequestSchema` parses the result. It passes today and protects the later tasks.
- [x] **Step 3: Run** `pnpm vitest run tests/unit/infinite-worlds-import.test.ts` and `pnpm check:data`. Expected: both pass.
- [x] **Step 4: Commit.**

### Task 2: Every source value fits

**Files:**
- Create: `packages/domain/src/infinite-worlds-mapping.ts`
- Modify: `packages/domain/src/infinite-worlds.ts` (`eventTriggers`, `conditionTrigger`, `inferGenre`, `playableCharacter`, `convertInfiniteWorldsWorld`)
- Test: `tests/unit/infinite-worlds-import.test.ts`

**Interfaces:**
- Produces: `importInfiniteWorldsWorld(value): { world; report }`, where `report` is `InfiniteWorldsImportReport`:

```ts
export type InfiniteWorldsImportReport = Readonly<{
  /** Known fields that hold something and are stored but not used by stories. */
  kept: readonly string[];
  /** Top-level fields this importer does not know. */
  unknown: readonly string[];
  originalKept: boolean;
  warnings: readonly string[];
}>;
```

- `convertInfiniteWorldsWorld(value)` stays and returns `importInfiniteWorldsWorld(value).world`, so its other callers do not change. The report must stay outside the world: `portableWorldSchema` drops unknown keys.

- [x] **Step 1: Write the failing tests**, one per row:

| Input | Expected |
| --- | --- |
| Title and character name of 250 characters | Import succeeds, at most 200 characters, one warning each |
| Author style of 2,500 characters | Tone at most 2,000; the full text is in rules under *Full author style* |
| Ending text of 4,500 characters | `assessWorldCampaignReadiness` is ready |
| 201 triggers and both endings | 200 rules, both endings present, one warning |
| Trigger name of 320 characters | Label at most 300 |
| A trigger condition `{ "itemName": "Lamp", "isLit": true }` | `item name: Lamp; is lit: true`, no braces |
| Empty tracked-item list | No `Initial tracked item values` anywhere |
| `illustrGenre` present | It is the genre |
| No genre hint at all | Genre is empty, not a made-up label |

- [x] **Step 2: Run them.** Expected: every row fails, some with a thrown Zod error.
- [x] **Step 3: Add the helpers.**

```ts
/** Shortens at a word boundary. The full text stays in the original file. */
export function fitText(value: string, maximum: number): { text: string; shortened: boolean } {
  const trimmed = value.trim();
  if (trimmed.length <= maximum) return { text: trimmed, shortened: false };
  const cut = trimmed.slice(0, maximum - 1).replace(/[\uD800-\uDBFF]$/u, "");
  const space = cut.lastIndexOf(" ");
  return { text: `${(space > maximum / 2 ? cut.slice(0, space) : cut).trimEnd()}…`, shortened: true };
}

/** Source objects as plain words, so a rule never holds raw JSON. */
export function readableSource(value: unknown): string {
  if (Array.isArray(value)) return value.map(readableSource).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    return Object.entries(value)
      .map(([key, entry]) => [key.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/_/gu, " ").toLowerCase(), readableSource(entry)] as const)
      .filter(([, entry]) => entry).map(([key, entry]) => `${key}: ${entry}`).join("; ");
  }
  return value === null || value === undefined ? "" : String(value).trim();
}
```

- [x] **Step 4: Use them in the converter.**
  - Replace `compact(...)` with `readableSource(...)` in `eventTriggers` and `conditionTrigger`.
  - Fit the finished condition, which includes its label prefix, not only the source text.
  - Keep the first `200 − endings` triggers, then the endings.
  - Genre is `illustrGenre`, else the keyword guess, else empty.
- [x] **Step 5: Run the file again.** Expected: pass. Update an older assertion only when it states a behaviour this plan changes, and say so in the commit.
- [x] **Step 6: Commit.**

### Task 3: Characters filled in from the source

**Files:**
- Modify: `packages/domain/src/infinite-worlds-mapping.ts`, `packages/domain/src/infinite-worlds.ts` (`playableCharacter`)
- Test: `tests/unit/infinite-worlds-import.test.ts`

- [x] **Step 1: Write the failing tests.**
  - *Mira Vale*: the description is in `profile.story.background`, `characterText` is empty, and eyes, hair, skin, age and clothing are in their fields.
  - The description reaches the story: `characterFictionAuthority(null, character).profile.story.background` equals it.
  - `characterVisualReference` contains the eyes and the clothing, and the name once.
  - *Tobin Reed (Ferryman)*: the name is unchanged and the aliases are `Tobin Reed` and `Ferryman`.
  - *Ansel*: no profile and empty `characterText`.
  - A description of 21,000 characters is whole in `unclassifiedNotes`.
  - Pronouns are empty for every character.
- [x] **Step 2: Run them.** Expected: fail, because no profile exists.
- [x] **Step 3: Add the portrait line and alias rules.**

```ts
const PORTRAIT_LINE = /^(?:an?\s+)?(\d{1,4})[- ]years?[- ]old\s+(male|female|man|woman|boy|girl|non-?binary|androgynous)\b\s*(.*?)\s*\bwith\s+(.+)$/isu;
const PORTRAIT_FIELDS = [
  ["eyes", /\beyes\b/iu],
  ["hair", /\b(?:hair|haired|pigtails?|ponytail|braids?|mohawk|bald|beard|moustache|mustache|mutton\s?chops?|sideburns|stubble)\b/iu],
  ["skinOrComplexion", /\b(?:skin|complexion)\b/iu]
] as const;

/** Splits "a 30 year old male pilot with grey eyes and short hair". Any other text stays whole. */
export function portraitAppearance(value: string): Record<string, string> {
  const line = value.trim();
  const match = PORTRAIT_LINE.exec(line);
  if (!match) return line ? { otherVisualDetails: line } : {};
  const fields: Record<string, string> = { apparentAge: `${match[1]} years old`, genderPresentation: match[2]!.toLowerCase() };
  const add = (field: string, part: string) => { fields[field] = fields[field] ? `${fields[field]}; ${part}` : part; };
  if (match[3]!.trim()) add("otherVisualDetails", match[3]!.trim());
  for (const part of match[4]!.split(/\s*,\s*(?:and\s+)?|\s+and\s+(?=[^,]*$)/iu).map((entry) => entry.trim()).filter(Boolean)) {
    add(PORTRAIT_FIELDS.find(([, pattern]) => pattern.test(part))?.[0] ?? "otherVisualDetails", part);
  }
  return fields;
}

/** "Tobin Reed (Ferryman)" gives both names. "(age 12)" and "(female)" are not names. */
export function parentheticalAliases(name: string): string[] {
  const match = /^(.+?)\s*\(([^()]{1,80})\)$/u.exec(name.trim());
  if (!match) return [];
  const inner = match[2]!.trim();
  const isName = inner.length >= 3 && /^\p{Lu}[\p{L}'’.-]*(?:\s+(?:(?:the|of|de|von|van)\s+)?\p{Lu}[\p{L}'’.-]*){0,3}$/u.test(inner);
  return isName ? [match[1]!.trim(), inner] : [];
}
```

- [x] **Step 4: Build the profile in `playableCharacter`.** Add a profile only when at least one field has a value. Fit each appearance field to its own limit.
- [x] **Step 5: Run the tests.** Expected: pass. Also run `tests/unit/world-library.test.ts` and `tests/unit/portable-import-export-composition.test.ts`.
- [x] **Step 6: Commit.**

### Task 4: One rule for what a character still needs

**Files:**
- Create: `packages/contracts/src/character-completeness.ts`; export it from the package index
- Modify: `packages/client-core/src/characters/world-roster.ts` (`isThinWorldCharacter`)
- Test: create `tests/unit/character-completeness.test.ts`; extend `tests/unit/character-world-roster.test.ts`

It lives in `contracts` because the server preview and both web apps need it, and `client-core` may not import `domain`.

- [x] **Step 1: Write the failing tests.** Name only, name repeated as text, and an empty profile give `name_only`. Text only and notes only give `needs_expansion` with all four sections missing. Background and appearance give `needs_expansion` with `personality` and `motivation` missing. All four give `complete`.
- [x] **Step 2: Run them.** Expected: fail, module not found.
- [x] **Step 3: Add the rule.**

```ts
import type { PlayableCharacter } from "./world-library.js";

export type CharacterSection = "background" | "personality" | "motivation" | "appearance";
export type CharacterCompleteness = Readonly<{ level: "complete" | "needs_expansion" | "name_only"; missing: readonly CharacterSection[] }>;

const SECTION_FIELDS: Readonly<Record<CharacterSection, readonly (readonly ["story" | "appearance", string])[]>> = {
  background: [["story", "role"], ["story", "background"]],
  personality: [["story", "personality"], ["story", "voiceAndMannerisms"]],
  motivation: [["story", "motivations"], ["story", "goals"], ["story", "fearsAndConflicts"]],
  appearance: ["ancestryOrSpecies", "apparentAge", "genderPresentation", "build", "skinOrComplexion", "face", "eyes", "hair",
    "distinguishingFeatures", "clothing", "equipmentAndAccessories", "otherVisualDetails"].map((field) => ["appearance", field] as const)
};
const filled = (value: unknown) => Array.isArray(value) ? value.length > 0 : Boolean(String(value ?? "").trim());

/** What a roster entry still lacks. Derived on every read, never stored, so an edit updates it at once. */
export function characterCompleteness(entry: Pick<PlayableCharacter, "name" | "characterText" | "profile">): CharacterCompleteness {
  const profile = entry.profile as Record<string, Record<string, unknown> | undefined> | undefined;
  const missing = (Object.keys(SECTION_FIELDS) as CharacterSection[])
    .filter((section) => !SECTION_FIELDS[section].some(([group, field]) => filled(profile?.[group]?.[field])));
  // An older import wrote the name into the text. That is not a detail.
  const text = String(entry.characterText ?? "").trim();
  const hasText = filled(entry.profile?.unclassifiedNotes) || (text !== "" && text !== String(entry.name ?? "").trim());
  if (!missing.length) return { level: "complete", missing };
  return { level: missing.length === Object.keys(SECTION_FIELDS).length && !hasText ? "name_only" : "needs_expansion", missing };
}
```

- [x] **Step 4: Make `isThinWorldCharacter` ignore text that only repeats the name.** Change nothing else there. It still counts an appearance-only character as thin, and it still drives *Only a name so far*, which several tests and screens use.
- [x] **Step 5: Run both files and** `pnpm check:client-boundaries`. Expected: pass.
- [x] **Step 6: Commit.**

### Task 5: Keep the original file

**Files:**
- Create: `packages/domain/src/infinite-worlds-original.ts`, `packages/contracts/src/sensitive-keys.ts`, `docs/architecture/0055-infinite-worlds-original-source.md`
- Modify: `packages/domain/src/infinite-worlds.ts`, `packages/database/src/world-repository.ts` (`SENSITIVE_WORLD_KEYS` moves to contracts)
- Test: create `tests/unit/infinite-worlds-original.test.ts`; extend `tests/integration/source-world-portability.integration.test.ts` and `source-world-system-archive-portability.integration.test.ts`

- [x] **Step 1: Write ADR 0055.** Record rulings 1 and 2, the wider meaning of `sourceMaterial`, the limits, and that it amends 0027 without contradicting it.
- [x] **Step 2: Write the failing unit tests.**
  - The stored text parses back to the fixture.
  - `apiKey` and `accessToken` keys are gone at any depth.
  - A picture address with a query string or a login part keeps only its plain address, because a signed link is a credential.
  - An export above the limit is stored compact; above that, only the fields the world does not use; above that, nothing, with `originalKept: false` and a warning. The import succeeds each time.
  - `kept` lists non-empty known fields, `unknown` lists `harbourBells`, and neither lists empty values.
- [x] **Step 3: Run them.** Expected: fail.
- [x] **Step 4: Implement.** Redact the parsed object first, then serialise it. Build the field with the existing functions:

```ts
const source = normalizeSourceDocument("Infinite Worlds world export", text, INFINITE_WORLDS_SOURCE_DOCUMENT_ID);
return buildWorldSourceMaterial({ source, boundaryParagraphId: source.paragraphs.at(-1)!.id, acceptedFacts: [], fieldEvidence: [] });
```

  Export `INFINITE_WORLDS_SOURCE_DOCUMENT_ID = "infinite-worlds-json"` from `contracts`. Use the fixed document name above: a file name can contain personal details.
- [x] **Step 5: Add the prompt guard.** Build the story, choices, tracking, cover and segment requests for a campaign of the fixture world. Assert that `DESIGN-NOTE-MARKER` is in none of them.
- [x] **Step 6: Add the round trips.** Export and import the fixture world as World JSON, Campaign Archive and System Archive. The stored original and the profiles are identical each time.
- [x] **Step 7: Save the world from each editor** with one changed field. The original must survive. `worldContentFromForm` in Nexus spreads the current content; check the Web-Next save path as well.
- [x] **Step 8: Run the tests and commit.**

### Task 6: A preview that tells the truth

**Files:**
- Modify: `packages/application/src/imports/types.ts` (`InfiniteWorldsJsonPreview*Projection`), `http-compatibility.ts` (`mapWorldJsonPreview`), `packages/database/src/import-repository.ts` (`validWorldJsonPreview`), `services/runtime/src/portable-import-export-composition.ts` (`previewInfiniteWorlds`, `worldProjection`), `packages/domain/src/infinite-worlds-mapping.ts`, `apps/web/src/nexus.js` (`previewInfiniteWorldsSource`, `importStory`)
- Test: `tests/unit/portable-import-export-composition.test.ts`, `tests/integration/import-repository.integration.test.ts`, `tests/integration/production-import-export-routes.integration.test.ts`, `tests/e2e/legacy-management-workflows.e2e.test.ts`

**Interfaces:** all new fields are optional.

```ts
characters: readonly Readonly<{ index: number; name: string; completeness?: CharacterCompleteness }>[];
source?: Readonly<{ originalKept: boolean; kept: readonly string[]; unknown: readonly string[] }>;
```

- [x] **Step 1: Write the failing tests.** The route's preview of the fixture returns the three levels, `kept`, `unknown` and the narration warning. A stored preview without the new fields is still valid. A stored preview with a wrong level is refused.
- [x] **Step 2: Extend all four places.** `mapWorldJsonPreview` copies known fields only, so a field missed there disappears without an error.
- [x] **Step 3: Add the narration check** and warn when it finds something. Release 1 never changes the rules text.

```ts
const OTHER_PERSON = /\b(?:in|use|using|maintain|keep)\s+(?:the\s+|a\s+)?(?:first|third)[- ]person\b(?!\s+(?:who|that|to|they|he|she|you|i|we|in|on|at)\b)|\b(?:first|third)[- ]person\s+(?:perspective|narrat\w*|point of view|pov|voice|view|present|past|limited|omniscient)\b|\bas\s+['"‘“]I['"’”]/iu;
const NARRATION_ONLY = /\b(?:narrat\w*|perspective|point of view|pov|tense|refer to the player)\b/iu;

/** Finds paragraphs that ask for first or third person. `mixed` paragraphs also hold other rules. */
export function splitNarrationInstructions(instructions: string): { kept: string; setAside: string[]; mixed: string[] } {
  const setAside: string[] = [], mixed: string[] = [];
  const kept = instructions.split(/\n{2,}/u).filter((paragraph) => {
    if (!OTHER_PERSON.test(paragraph)) return true;
    const sentences = paragraph.replace(/^\s*(?:\d+[.)]|[-*•])\s*/u, "").split(/(?<=[.!?])\s+/u).filter((part) => part.trim());
    if (sentences.every((part) => OTHER_PERSON.test(part) || NARRATION_ONLY.test(part))) { setAside.push(paragraph.trim()); return false; }
    mixed.push(paragraph.trim());
    return true;
  }).join("\n\n");
  return { kept, setAside, mixed };
}
```

- [x] **Step 4: Show it in Nexus.** Keep today's first line, which a browser test reads. Below it add, each only when it has content:
  - one line per character: `Tobin Reed (Ferryman): needs expansion (personality, motivation)`;
  - `Kept with the world, not used by stories: design notes, art style`;
  - `Not recognised, kept with the world: harbourBells`;
  - the warnings.

  With more than 10 characters, show the count per level and list the names behind a disclosure. Build elements with `textContent`.
- [x] **Step 5: Change the success message** so that it says how many characters need expansion and where to find them.
- [x] **Step 6: Run the tests and commit.**

### Task 7: Marks and the original file in the editors

**Files:**
- Create: `packages/client-core/src/infinite-worlds-original.ts`
- Modify: `apps/web/src/character-editor/world-roster-lists.ts`, `apps/web/src/nexus.js`, `apps/web-next/src/world-editor-page.ts`, `apps/web-next/src/character-workspace-model.ts`
- Test: `tests/unit/nexus-world-roster-lists.test.ts`, `tests/unit/web-next-world-library.test.ts`, one browser test in `tests/e2e/legacy-ui-world-readiness.e2e.test.ts`

- [x] **Step 1: Check the risk first.** `apps/web-next` pages have a long bug-fix history. Run `get_risk` on the two files.
- [x] **Step 2: Write the failing tests** for the roster label. *Mira Vale* reads `Needs expansion: personality, motivation`. *Ansel* keeps `Only a name so far`. A complete character has no label.
- [x] **Step 3: Add the label** to the card's detail line in both apps, in muted text. It is information, not an error.
- [x] **Step 4: Add a closed section, *From the original file*,** to both world editors. Show it only when the world has this document. List the design notes first, then the other kept fields, read-only and as plain text. `readInfiniteWorldsOriginal(content)` returns null for another document id or for text that does not parse.
- [x] **Step 5: Check it in a browser** at phone and desktop width, with keyboard only, and take the screenshots `AGENTS.md` asks for through `captureEvidence`.
- [x] **Step 6: Run the tests and commit.**

### Task 8: Documentation and final checks

**Files:**
- Modify: `docs/nexus-guide/worlds/import-export.md`, `docs/reference/capabilities.md`, `docs/ui/API_UI_CONTRACTS.md`, `CONTEXT.md` (add **Character Completeness**; widen **Source Material** if it is defined by then)

- [x] **Step 1: Document** what is filled in, what is kept, what the three levels mean, that a re-import makes a new world, and that an exported world includes the original file.
- [x] **Step 2: Run** `pnpm check`, the unit suite, the import, archive and world integration files, and `pnpm --dir docs build`.
- [ ] **Step 3: Import a real export by hand** in a local instance. Create a campaign and play one turn. Do not commit that file.
- [x] **Step 4: Compare each row of the field table** with the result, and correct the table if it is wrong.

---

# Release 2: Assisted expansion

Every result is reviewed before it is saved. Nothing runs during the import.

### Task 9: The organizer can use the world's rules

**Files:** `services/runtime/src/provider-character-organization-adapter.ts` (`characterProfileOrganizerSources`), its unit tests.

Exports often put character facts in the instructions. The organizer reads genre, tone, premise and background, but not `world.rules`.

- [ ] Add `world.rules` as an evidence source, within the prompt limits. Every filled field still needs an exact quote.
- [ ] Test that a fact stated only in the rules can fill a field, and that a rule about another character cannot be quoted for this one without a review warning.
- [ ] Check whether the source-key list is stored in a prepared execution. If it is, this is a rollback boundary: ship the reader first.

### Task 10: Sort details for every marked character

**Files:** Nexus and Web-Next world editors, `packages/client-core`, browser tests.

- [ ] Add **Sort details** above the roster when at least one character needs expansion. State the number of provider calls before it starts.
- [ ] Run the existing organizer one character at a time. All calls use the same draft revision, because the organizer does not change the draft.
- [ ] Show each result with its quotes. The user accepts, edits or skips each one. Save everything accepted as **one** draft update.
- [ ] Stop at any time and keep finished results. One failure does not end the run.
- [ ] A draft changed in another tab gives the existing revision conflict, and accepted results are not lost.

### Task 11: Propose the characters the text names

**Files:** `packages/contracts/src/provider-output-schema.ts`, `world-library.ts`, `services/runtime/src/provider-world-generation-adapter.ts`, `apps/web/src/character-editor/suggest-cast.ts`.

The existing cast suggestion invents people. This step finds people who are already in the text.

- [ ] Add an operation that returns names, a role and an exact quote with its source field. Drop any entry whose quote is not in the source, and any name already on the roster.
- [ ] Reuse the suggestion dialog. Each accepted entry becomes a **supporting** character that is available but does not start in the story. Its role comes from the quote, and completeness marks it as needing expansion.
- [ ] Offer the existing AI expansion as a second, separate action. Label its text *Written by AI* in the review. Do not store that label: a System Archive would drop it, and a saved draft is the user's own text.
- [ ] Decide the operation name's effect on stored execution records before merging, as in Task 9.

---

# Release 3: Pictures and play

### Task 12: Portraits and cover, with consent

**Files:** a new route and composition beside `services/runtime/src/character-photo-composition.ts`; reuse `downloadArtifact` (`illustration-image-job-adapter.ts`), `prepareUploadedPhoto`, the photo publication, `setWorldCharacterPhoto` and `selectWorldCover`.

- [ ] After an import with pictures, offer **Get pictures**. Name the host and say that it will see this server's address.
- [ ] The request names the world and the characters only. The server reads the addresses from the stored original, so a client can never supply one.
- [ ] Allow `https` only. Keep the existing private-address block, redirect limit and format check. Uploaded photos are limited to 10 MB.
- [ ] Each picture succeeds or fails alone, and a failure never changes the world. A dead link shows *The picture is no longer available*.
- [ ] The photos change the draft. Say that a new version must be published before campaigns use them, because the import has already created version 1.
- [ ] Test private addresses, a redirect to one, an oversized file, a wrong format, an archived world, and a draft that changed during the download.

### Task 13: The world's art style

**Files:** `packages/contracts/src/world-library.ts`, `system-archives.ts`, `packages/database/src/system-archive-export-repository.ts`, `world-repository.ts` (`createCampaign`), the world editors.

- [ ] Store one text of at most 500 characters in `defaults.illustrationStyle`. Build it from `imageStyle` and the `illustrationStyle*` fields, high priority first, character lines prefixed with `Characters:`.
- [ ] When a campaign is created from such a world, create its illustration settings with this art style and with pictures still **off**. Check that every other value equals the defaults used when no row exists.
- [ ] Emit the key in a System Archive only when it is set. **This is a rollback boundary.** Ship the reader one release earlier.

### Task 14: Endings that fire once

**Files:** `packages/contracts/src/generation.ts` (`playerEventTriggerSchema`), `system-archives.ts`, `packages/domain/src/campaign-event-triggers.ts` (`RULE_FIELDS`), `services/api/src/world-campaign-application-adapter.ts`, `services/runtime/src/generation-executor-adapter.ts` (the *before* and *after* filters), the rule editors.

- [ ] Add an optional `once: true`. A rule with it is skipped once `triggeredCount` is above 0. Set it on both endings, and on a source trigger that says it cannot fire again, once a real export confirms that field.
- [ ] Test undo and regenerate: a removed turn must let the ending fire again. Test branch, transfer and all archives.
- [ ] Emit it only when set. **This is a rollback boundary**, as in Task 13. Ship both readers together.
- [ ] The defeat text can say that the story is over, while the story contract lets the player continue after a death. Keep the contract, and note this in the guide.

### Task 15: Narration and companion choices

**Files:** `packages/contracts/src/imports.ts` (`infiniteWorldsImportRequestSchema`), the converter, the composition, `apps/web/src/nexus.js`.

- [ ] **Narration:** `keep` (default) or `set_aside`. Setting aside uses `splitNarrationInstructions`, removes only whole paragraphs that are about narration, and shows the exact text first. A mixed paragraph is never changed. The text stays in the original.
- [ ] **Companions:** a choice that gives every playable character the use `both`, not started by default. A new campaign then offers the characters the player did not choose.
- [ ] Both choices are part of the request, so changing one makes a new preview and a different duplicate check.

---

## Done means

- The fixture world imports with every field used, kept or named as not recognised.
- Every imported character is filled in from the source or marked with what it lacks.
- Every world that imports can start a campaign.
- The original survives editing and every archive, and no model request contains it.
- A real export has been imported by hand and played for one turn.
