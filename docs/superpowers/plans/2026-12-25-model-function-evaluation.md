# Which Model Is Best at Which Function

**Goal:** Given any number of text models, show for each supporting function of Nexus how often each model gives a usable and a correct answer, and how fast it is.

**Status:** Design, written on 25 December 2026. Nothing is started. Stage 1 can be implemented once its owner says so. Stage 2 needs the decisions listed at the end.

**Audience:** The agent that implements it. Read `AGENTS.md`, [ADR 0060](../../architecture/0060-auxiliary-model.md) and this plan first.

**Base:** The clothing rules (`outfit_v3`, `sceneOutfits`, `tests/fixtures/cast-facts/outfit-v3.v1.json`) exist only on `feature/dynamic-character-appearance` (`97fa9ff7` when this was written), which is not merged. Branch from it, or from `main` once it is merged. Do not add commits to that branch.

## Why

Nexus can use any text model, but nothing shows which one is good at a function. A comparison on 25 December 2026 showed how much this matters. Both models got the same 34 made-up picture scenes, one run each:

| | Gemma 26B | Gemma 31B |
| --- | --- | --- |
| Usable answers | 33 (1 timed out) | 30 (4 repeated list entries up to 25,000 tokens) |
| Right clothes on the right people, straight from the model | 23 of 33 | 30 of 30 |
| The same after the check in Nexus | 30 of 33 | 30 of 30 |

One combined score would hide all three findings: the 31B is more accurate, it is also the one that sometimes does not stop, and the check in Nexus closes most of the gap. These numbers came from a route that does **not** enforce the answer format, so the endless answers may not happen in real jobs. That is not tested.

## What exists

`pnpm compare:auxiliary` (`scripts/compare-auxiliary-model.ts`, `scripts/lib/auxiliary-comparison*.ts`) is the base. Extend it; do not write a second runner.

- `COMPARISON_TASKS` has 16 tasks. Two of them, `follow-ups` and `notes`, are prototypes of a split turn.
- Every request is built, read and checked by the application's own code. Keep this property. It is why the results mean something.
- `measureCase` sends one request and never the repair. Outcomes are `valid`, `repair`, `invalid` and `failed`.
- Two transports: `createNexusTransport` (a running Nexus) and `createDirectTransport` (an OpenAI-compatible server).
- The report holds no text of an answer, no address and no key. A test guards this.

What is missing:

1. **Exactly two models**, bound to the roles `auxiliary` and `story`. Both must be given, and they must differ.
2. **No enforced format.** `ModelRequest` has only `systemPrompt`, `input` and `maxOutputTokens`. The stand-in provider `execution()` in `auxiliary-comparison-tasks.ts` drops the response contract that an adapter passes. Tracking puts the schema in the prompt instead.
3. **Endless answers look like any other invalid answer.** The report shows only the problem text "output limit".
4. **Nothing separates the model from the check in Nexus.** For pictures, only visible people are scored, and clothes are not.
5. **Few cases**: one picture scene, and only a few for tracking.
6. **No versions in the report**, so two reports cannot be compared safely.

Other evaluations stay separate: `evaluate:chronicle` (retrieval), `evaluate:story-continuity` and `probe:structured-output` (whether a provider honours a schema).

## Decisions for stage 1

**A new command, the same code.** `pnpm evaluate:models` takes a list of models and measures accuracy. `compare:auxiliary` keeps its options, output and meaning, because it answers another question: may this work move away from the story model? Both use the same tasks, `measureCase` and transports.

```text
pnpm evaluate:models --models A,B,C (--base-url URL | --nexus-url URL --profile ID)
  --tasks a,b        Default: character-tracking, picture-prompt, trigger-before, trigger-after
  --runs N           Default: 3
  --format enforced|prompt   Default: enforced with --base-url. Only "prompt" is possible with --nexus-url
  --cases open|unseen|all    Default: all, reported apart
  --max-requests N   Refuses to start above this number. Default: 2000
  --dry-run          Prints the number of requests for each model and task, and sends nothing
  --output FILE      Writes the result as JSON after each task. An existing file with the same fingerprint is continued
```

**One model after another, not in turns.** A server may have to load a model again after every change. All requests of one model run before the next one starts.

**Four results for each function, and never one combined score:**

| Result | Meaning |
| --- | --- |
| Usable | Share of requests whose answer the application accepts. The rest is split into: endless (stopped by the token limit), wrong format, refused, no answer |
| Right from the model | Share of **all** requests whose raw answer is right, before a check in Nexus corrects it |
| Right in the end | Share of **all** requests that are right after the checks. This is what a player gets, so tables are sorted by it |
| Time and tokens | Median and slowest, over the requests that were answered |

An unusable answer counts as not right. Otherwise a model that answers only easy cases would win. Print "right among usable answers" as an extra column.

A function without a correcting check has the same value in both "right" columns. Print `-` in the first.

**Report mistakes by kind.** For yes/no questions keep `wronglyPassed` and `wronglyFailed`. For clothes, count: missing garment, garment that came off, garment on the wrong person. For tracking, also count wrong recorded changes. A wrong change is worse than a missed one, because it is carried into later turns.

**Say when two models are too close.** Compare them case by case. A case counts for a model when most of its runs are right. Take only the cases where the two models differ, and use an exact two-sided sign test. Above p = 0.05, print "no clear difference". With this rule, six differing cases must all favour the same model. Three runs of one case are not three independent cases, so never count them as such.

**Open and unseen cases.** Each case is `open` or `unseen`. Nobody changes a prompt or a check because of an unseen case. The report prints both groups. If an unseen case is used for tuning, mark it `open` and write a new one. In the tracking fixture the split is by paragraph number and already exists (`split`, `isHeldBackCastFactParagraph`).

**Fingerprint.** The report stores the version of the report format, a hash of the exact system prompt and schema of each task, a hash of its cases, the format mode, the temperature, the token limits, the number of runs and the commit. A comparison of two reports refuses tasks whose hashes differ, and names them. Model names can stay the same while the file behind them changes, so also store the date.

## Work, in order

Each step is a commit with its tests. Extend `tests/unit/auxiliary-comparison.test.ts` where the behaviour is shared. No step needs a database migration or changes the application at run time.

### 1. Enforce the real answer format

- Give `ModelRequest` an optional `responseContract` in the existing type `PreparedResponseContractV2`, and pass it on in `execution()` and `createDirectTransport`. `ProviderRequest.responseContract` exists already. First read how `preparedTextExecutor` builds a request for a frozen route, and reuse that code instead of building `response_format` by hand.
- Take the schema from `getProviderOutputSchemaV2(operation, version)` with the version the application uses. Tracking then sends the schema through the contract and not in the prompt, as real jobs do.
- Use the token limit of the real job for each task, for example 8,192 for pictures (`services/runtime/src/illustration-platform-adapter.ts`), 8,192 for Flesh out and 2,048 for scene suggestions.
- A server can accept a schema and ignore it. Before the first task, send one request whose prompt asks for something the schema forbids. If the answer breaks the schema, stop and say so. Do not fall back to `prompt` without a word.

**Done when:** a test shows the contract on the wire for tracking and pictures; a server that ignores the schema is reported; `--format prompt` still works.

### 2. Accept any number of models

- Replace the role in the runner's sample with a model label. `compare:auxiliary` maps its two roles to it, and its report stays as it is.
- Add option parsing, `--dry-run`, `--max-requests`, and continuing an output file. Continue only when the fingerprint matches. Ask again for `failed`, not for `invalid`.
- Add the outcome `endless` for an answer that ended at the token limit.

**Done when:** the existing tests pass unchanged; a run with three models that is stopped half way can be continued without asking a finished case again.

### 3. Separate the model from the check

- Add optional `rawAnswers` and `mistakes` to `ComparisonAnswer`, next to `answers`.
- Pictures: `rawAnswers` come from the clothes the model wrote, `answers` from `resolveIllustrationScene`, which calls `sceneOutfits`.
- Tracking: the check refuses facts and does not correct them, so report only the end result and the reasons.

**Done when:** a made-up answer that puts a coat on the wrong person is wrong in `rawAnswers` and right in `answers`.

### 4. Add the cases

- **Tracking:** read all 53 paragraphs and the 9 story turns of `outfit-v3.v1.json`. Send the outfit before the paragraph as `currentClothing`. Score a paragraph as right only when every person has exactly the expected change. Story turns use the correct outfit from the turn before and not the model's own, so one mistake counts once. One held-back paragraph was already used to correct a rule on 25 December; the owner's session did not record which one here, so write two new held-back paragraphs.
- **Pictures:** move the 34 scenes in `picture-scenes.ts.txt` and the 10 in `picture-scenes-unseen.mts.txt` to `tests/fixtures/illustration-clothes/`. Replace the regular expressions with plain garment words. The 34 are `open`, because the check was tuned on some of them. The 10 are `unseen`.
- **Event triggers:** add at least 20 invented cases, half of them "no". Include events that are only planned, feared, remembered or half finished.
- Write 10 more unseen picture scenes that no existing check was run on.

**Done when:** a unit test feeds the correct answer of every case through the evaluation and gets it right, and feeds one wrong answer for each kind of mistake and gets it wrong. This finds errors in the cases before any model is asked.

### 5. Report

Print one table for each function, sorted by "right in the end":

```text
Picture prompts, 54 cases, 3 runs, format enforced
Model   Usable  Endless  Right from model  Right in the end  Unseen  Median  Slowest
B       ...
A       ...
B is better than A (cases that differ: 9 to 1).
```

Below it list the mistakes by kind and the IDs of cases that every model gets wrong. Such a case is often a fault of the prompt, the check or the case itself. End with "A person decides"; the command never changes a setting.

**Done when:** the output of a fake run is covered by a test, and holds no answer text, address or key.

### 6. Documentation and a first real run

- Describe the command in `docs/installation/provider-configuration.md` and `docs/workflows/testing.md`.
- Ask the owner before any run on their model server, and name the models and the number of requests. With 116 tracking and picture cases, about 20 trigger cases and 3 runs, expect roughly 400 requests for each model.
- Repeat the comparison of the two Gemma models with `--format enforced`. The open question is whether endless answers still happen when the format and the limit of 8,192 tokens apply. The schema already allows no more than 8 people (`MAX_ILLUSTRATION_CAST_MEMBERS`), so a server that enforces `maxItems` should stop the repetition.

## Rules for running it

- **Prefer `--base-url`.** The person who runs the command sets `OPENAI_COMPATIBLE_API_KEY`. An agent does not ask for, enter or print a key.
- **`--nexus-url` has limits.** Nexus takes 10 provider requests a minute. Giving up a request can also cost Nexus a database connection until it is restarted, when `SYSTEM_ARCHIVE_ENABLED=true` (`services/api/src/system-import-gate.ts`, not fixed when this was written). Use a timeout longer than the slowest answer, 295 seconds or more, and stop only between two requests.
- **One request at a time.** Parallel requests change the times and slow down the owner's stories.
- **Invented content only.** The repository is public. Use made-up adult characters in ordinary clothes, and nothing from a real story.
- These runs are not part of CI. The tests use fake transports.

## Other functions

| Function | Judged by | State |
| --- | --- | --- |
| Character tracking, clothes, picture people | Known answers | Stage 1 |
| Event triggers before and after the story | Known answers | Stage 1, more cases needed |
| Scene coverage, event coverage, action assessment | Known answers | Tasks exist. Add 20 or more cases each |
| Choice repair | Rules: four different, valid choices | Task exists |
| Generate, import, organize, suggest and Flesh out characters | Partly: filled fields, kept facts, no contradiction to the source | Tasks exist and count fields. Add planted facts, as in `notes` |
| Chronicle search and embedding models | Known answers | Its own evaluation |
| Story continuity | Planted facts | Its own evaluation |
| Finished pictures: right people and clothes | A person, or a vision model that was itself checked against a person | Nothing exists. A separate plan |
| Style and quality of writing | A person choosing between two unnamed answers | Nothing exists. A separate plan |

A language model as judge is not part of this plan. Its own mistakes would have to be measured first.

## Stage 2: in the application

Only after stage 1 has been used for real models and its results were useful.

- **Where:** a page **Test models** under the provider settings. The owner chooses models and functions, sees the number of requests and, for a priced profile, the highest possible cost, and then starts.
- **Shared code:** cases and scoring move from `scripts/lib` to a package that both the command and the worker use. The worker runs the test as a durable job, one request at a time, through the ordinary prepared route. So the format, limits and cost records are the real ones.
- **Priority:** a test waits while a story turn or another job needs the same provider. It can be paused and cancelled between two requests.
- **Result:** per function "Good", "Usable with checks", "Poor" or "Not clear yet", with the numbers behind it. Results are stored with their fingerprint and marked as outdated when a prompt or the cases change.
- **It never changes a setting.** It may offer a link to the setting.
- **Needs:** a database migration, an ADR, API authorization for the owner, tests in a browser, and a guide page.

## Decisions the owner still has to make

None of these blocks stage 1.

1. **Is stage 2 wanted at all?** Decide after the first real use of the command.
2. **One Auxiliary model, or one for each function?** ADR 0060 chose one model for all supporting work of a campaign. If the results show different winners, that decision can be opened again. Do not change it as part of this plan.
3. **What is good enough?** The limits for "Good" and "Poor" should come from real results, not from this plan.

## Files beside this plan

`2026-12-25-model-function-evaluation/` holds copies of temporary working files, so that they are not lost. They are source material, not code to keep: they contain local paths and were written for one session. Delete the folder in step 4, when the fixtures exist.

| File | Content |
| --- | --- |
| `picture-scenes.ts.txt` | 34 picture scenes with wanted and unwanted clothes |
| `picture-scenes-unseen.mts.txt` | 10 scenes that were not used for tuning, with a right and a mixed-up answer each |
| `picture-judge.mts.txt` | Scores clothes before and after the check |
| `tracking-judge.mts.txt` | Scores tracking answers on the outfit fixture |
