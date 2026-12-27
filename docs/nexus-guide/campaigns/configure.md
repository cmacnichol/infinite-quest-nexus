# Configure a campaign

Open **Campaigns** and select a campaign. Inside a story, **Campaign Tools → Campaign settings** leads to the same place. The settings are divided into pages:

| Page | What you do there |
| --- | --- |
| **Overview** | Change the title and see the reported costs |
| **Story** | Choose Play Mode, response length, story context, providers, and memory |
| **Characters** | Configure character tracking and matching |
| **State** | Correct what the story remembers now |
| **History** | Read accepted turns, correct a narration, or restart from a turn |
| **Chronicle** | [Inspect](../chronicle/inspect.md) and configure the campaign's memory |
| **Illustrations** | [Configure pictures](../providers/images.md) |
| **Prompts** | Change [prompts](../prompt-library.md) for this campaign only |
| **World & Transfer** | [Move to a newer world version](./upgrade-world-version.md) or [continue in another world](./transfer-world.md) |
| **Data** | [Export](./import-export.md), [archive, or delete](./archive-delete.md) the campaign |

Each form has its own save button. Character tracking and matching save each change at once. Nexus asks before you leave a page with unsaved changes.

## Story behavior

On the **Story** page, the first form covers how the next turns are written. Select **Save story behavior** after a change.

- **Play Mode** is **Game — Action only**, **Game — Flexible**, or **Storyteller**. Game uses Action turns, stats, and Game trackers. Storyteller continues the story from your directions; it keeps stats and Game trackers but does not use them.
- **Response length** is **Brief**, **Standard**, **Long**, or **Extended**. It guides the length of a turn and is independent of the provider profile's maximum output.
- **Story context** is how much of the story each turn is written with, in tokens. The provider's own limit still applies.
- **Text provider** writes this campaign's story. **Use my default provider** follows your default.
- **Auxiliary model** decides who does supporting work such as Flesh out.

After the first turn, you can switch between **Game — Action only** and **Game — Flexible**, but not between Game and Storyteller. A queued, recoverable, or accepted job keeps its stored policy and is never converted by a later campaign save.

Semantic Retrieval and illustrations have their own providers. They do not inherit the story text endpoint or credentials.

## Reported costs

The **Overview** page lists the charges that your providers reported for **Story text**, **Illustrations**, and **Chronicle search**, with a total for each currency. They can include failed, rewound, or unattributed provider calls that are not visible as accepted turns. Local providers and providers that report no prices are not counted.

## Choose who does supporting work

Open the campaign's **Story** page. Under **Auxiliary model**, choose **Default**, **Story model** or one of your enabled Auxiliary profiles, then select **Save story behavior**. The page names the model that **Default** means now. Choose **Story model** to keep the campaign's text with its story provider. See [Choose for one campaign](../providers/auxiliary.md#choose-for-one-campaign).

A branch or a transferred campaign starts with the same choice. A new campaign and an imported Campaign Archive start on **Default**.

## Choose a memory level

Open the campaign's **Story** page, choose a **Memory level**, and select **Save campaign memory**.

- **Off** uses the legacy context path without continuity review.
- **Standard** improves authoritative character/world context and history retrieval.
- **Enhanced** also reserves space for a recent window of up to three accepted turns.
- **Max** also supports verified excerpts and optional evidence-based continuity review.

With Max memory, turn on **Check continuity before a turn is accepted** to review
each new draft before acceptance. Review adds a model request and can pause a turn
until you decide to keep or retry it. Clear the box to skip that extra review;
structure and mechanics validation still apply. The checkbox is disabled by default for new campaigns, branches and
imports. Existing saved review choices remain unchanged by the update.

Memory level and the checkbox apply to newly queued turns. Pending jobs retain
their frozen policy, including saved drafts awaiting review.

Story context remains a separate limit. When review is enabled, context selection
reserves room for review instructions, selected evidence, the future draft and the
same configured output allowance used for story generation. Optional history may
be omitted to fit. Required authority is never truncated, and the final review
request is checked again because token counts are estimates.

Saving a writer or event-extension prompt records it against the current output
shape automatically. You only need to save a prompt again if the **Prompts** page
says that its text was saved for earlier rules.

## Correct current continuity

Use **Campaign Tools → Edit Campaign State** in the story, or the campaign's **State** page. The editor always loads the latest campaign state, even while you are reading an earlier turn. Historical inspection remains read-only.

Edit the **Continuity summary**, **Private continuity scratchpad**, **Open threads**, and **Canonical facts**, then select **Save current state**. In a Game campaign you can also edit the trackers. Each fact/thread has its own multiline row; a newline does not create a new fact. IDs are managed automatically, so editing unrelated fields preserves existing fact identities. Private scratchpad text is for fictional continuity only; it is never indexed as Chronicle memory or sent for illustrations.

Saving affects future generation only. It does not rewrite or regenerate accepted narration, mechanics, or pictures. Wait for active or recoverable generation to finish or be resolved before saving. A stale-state conflict preserves your draft; select **Reload current state** before reconciling and saving it again. Copy the text you want to keep first, because reloading discards your edits.

Corrections become authoritative immediately. Only changed Chronicle documents need background indexing when enabled; scratchpad-only changes need none. Unavailable embeddings use the existing retrieval fallback. A correction that cannot fit the configured story context budget causes an explicit generation error instead of silently discarding your correction; shorten it or increase the campaign's context budget.
