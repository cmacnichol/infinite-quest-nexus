# Troubleshoot the player

## The first turn does not start

If **Begin Story** is disabled, select **Set up a text provider** below it. Under **Settings → Providers**, confirm that an enabled **Story text** profile has a selected model.

If a message says why the turn did not start, follow it.

## I expected an Auto choice

Auto classification and its provider role are retired. In a **Game — Flexible**
campaign, choose **Story Action** or **Story Direction** above the text box
before submitting. A Storyteller campaign accepts Story Direction only.

## Requested story events were not followed

Confirm that the turn was submitted as **Story Direction**. It requests the
stated events subject to world canon and corrected campaign continuity, and
skips independent semantic scene coverage. A Story Action treats prose as intent
that may be resolved rather than as a requested event.

## A choice submits before I can edit it

Open **Profile → User Profile** and clear **Submit turn choices automatically**. The change is saved at once.

## A turn failed or did not start

Read the message in the story. It says what happened and what to do next. See
[Recover a generation](./recovering-a-generation.md#a-turn-that-was-not-finished).

## I refreshed during generation

Wait for the page to reconnect to the durable job. Do not submit a duplicate action. If needed, open **Home** and select the story again.

## The story completed but no image appeared

This is expected when illustrations are disabled or the independent image job fails. Story acceptance does not depend on image success. Open the **Pictures** menu below the turn to make missing pictures, and check **Automatic pictures** on the campaign's **Illustrations** page. See [Optional illustrations](./illustrations.md).

## I am viewing an older turn and cannot act

Select **Go to the latest turn** to continue the current campaign. To continue from an older turn, open **History**, select the turn, and choose **Restart or Branch…**. See [Campaign continuity and history](./campaign-continuity.md).

## The model changed and appears to have lost continuity

The next request always bootstraps from database state, but a tight context budget can select a more compressed Chronicle view. Open the campaign's **Chronicle** page and select **Preview Story context** to see what the next turn would be written with. **Story context** and **Memory level** are on the campaign's **Story** page. Check the context window of the text provider too.

## Collect useful diagnostics

Record:

- Campaign and turn number
- Attempt ID and recorded failure from **Technical details**
- Correlation ID from an error
- Selected provider profile and model name, without its key
- Version and commit from **Campaign Tools → About**
- Whether the problem persists after reloading the same campaign

Never paste provider credentials, private reasoning, or an unredacted private campaign into a public issue.
