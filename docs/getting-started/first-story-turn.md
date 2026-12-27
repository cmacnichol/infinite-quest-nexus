# Generate your first story turn

Infinite Quest creates story turns through the durable Nexus Story Engine.

## Begin the story

A campaign without a turn shows the background story of its world and the first action. Select **Begin Story** to send that action as the first turn.

**Writing Turn 1…** shows that the turn is being written. Where the provider supports it, the text appears while it is written. If you scroll away, **Follow live** takes you back to the end of the text. **Cancel generation** stops the turn.

Only validated output is accepted. A failed or rejected generation cannot update campaign state or Chronicle memory.

## Submit the next turn

After the turn is finished:

- Select one of the suggestions, or
- Write your own text and select **Continue Story**.

Pressing Enter submits the typed turn. Use Shift+Enter for a new line.

A suggestion is sent immediately by default. To put suggestions into the text box instead, open **Profile → User Profile** and clear **Submit turn choices automatically**.

In a Game campaign, your text is a **Story Action**: what the character attempts. In a Storyteller campaign, it is a **Story Direction**: fiction requested for the next narration. World canon and corrected continuity still apply. A flexible Game campaign lets you choose between the two for each turn. See [Turn input modes](../player-guide/turn-input-modes.md).

## Confirm acceptance

The bar above the story shows the new turn, for example **Turn 2 of 2**. The accepted action and narration are now part of the append-only campaign ledger. Chronicle derives fiction-only memory from that accepted content.

**Inspect State** below the narration shows what the turn recorded, including the result of a check in a Game campaign. Private resolution details, parser diagnostics, rejected output, and hidden trackers do not enter narration or Chronicle memory.

## Refresh safely

If you refresh while a turn is being written, the page reconnects to the durable job and resumes progress. Do not submit the same action again while the existing job is active.

Continue with the [Player Guide](../player-guide/).
