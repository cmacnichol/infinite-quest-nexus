# Player interface

## Navigation

The navigation bar stays visible while you play:

- **Home** continues the story you read last and lists your recent campaigns.
- **Story** lists your campaigns and opens the one you select.
- **Campaigns** holds the settings, characters, state, history and pictures of each campaign.
- **Worlds** is where you create, edit and publish worlds.
- **Settings** holds providers, prompts, and import and export.

The bar also has a button for the light and dark theme, and the **Profile** menu. In a story it has two more controls: **Characters** and **Campaign Tools**.

## Story bar

The bar above the text shows the title of the story and **Turn N of M**:

- **Previous** and **Next** browse accepted turns. **Latest** goes to the end of the story.
- **History** opens **Turn History & State**. Search all turns, or enter a number under **Go to turn**. Select a turn, then read it, inspect its state, or restart or branch from it.
- **Reading** opens the reading settings.

While you read an earlier turn, **Go to the latest turn** takes you back. You cannot submit a new turn there. To continue from an earlier turn, restart or branch from it.

With **Continue reading through accepted turns** in your user profile, the turns follow each other on one page.

## A turn

An accepted turn can contain:

- The action or direction you submitted, folded away
- Narration
- Suggestions for the next turn, on the latest turn
- Optional generated artwork
- Provider-reported cost when the provider supplies it

The controls below the narration are:

- **Edit Response** corrects the text of the latest turn. It changes only the text, not the campaign state.
- **Inspect State** shows what the turn recorded, including the result of a check in a Game campaign.
- **Undo Latest** removes the latest turn after confirmation.
- **Pictures** makes, changes or hides the pictures of the turn. See [Optional illustrations](./illustrations.md).

Private mechanics, trigger reasons, scratchpads, parser diagnostics, and model reasoning are not story narration.

## Write the next turn

- Select a suggestion, or write your own text and select **Continue Story**. The text box holds up to 12,000 characters and shows how many you used. Your draft is saved on this device.
- **Interpret prompt as** switches between **Story Action** and **Story Direction** in a **Game — Flexible** campaign. See [Turn input modes](./turn-input-modes.md).
- **Point of view** chooses who is "you" in a Storyteller campaign. See [Actions and choices](./actions-and-choices.md#choose-whose-point-of-view-to-play).
- **Turn length** sets the length of the next turn only. See [Story response length](./story-length.md).
- **Retry Turn** writes the latest turn again. You can change your text first. The new version replaces the old one when it is finished.

## Reading appearance

Select **Reading** above the story, or **Aa** on a phone, to open the reading
settings next to the story. The story changes while you move a slider, and you
can go on reading and playing with the panel open. The same settings are in
**Profile → User Profile**, with a sample text.

| Setting | What it changes |
| --- | --- |
| **Column width** | About how many letters fit on a line, up to the full window. A phone always uses its whole width. |
| **Text size** | 14 to 28 pixels. |
| **Line spacing** | 1.2 to 2.2 times the text size. |
| **Paragraph spacing** | None, up to twice the text size. |
| **Picture size** | The part of the page for pictures beside the text. A phone shows pictures between the paragraphs instead. |
| **Page color** | The colors of the app, or a light, sepia or black page. |
| **Font** | With or without serifs. |

Changes are saved in your profile a moment after you make them, so they also
apply on your other devices. **Back to standard** resets all of these settings.

## Campaign Tools

- **Current World Setup** shows the campaign's world and version, its premise, its rules, and the names of the characters you could have started as. You can only read it.
- **Edit Campaign State** changes what the story knows now, for future turns.
- **Campaign settings** opens the campaign's **Story** page. **Return to story** brings you back.
- **Turn History & State** is the same as **History** above the story.
- **Activity Log** lists the copies you exported or printed since you opened the page.
- **About** shows the version, commit and build time of Nexus.
- **Export Markdown**, **Export HTML** and **Print PDF + images** make a copy to read. See [Save and export](./saving-and-exporting.md).
