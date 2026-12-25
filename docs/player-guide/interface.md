# Player interface

## Story header

The story header shows:

- **Turn N** for the current scene position
- **Viewing latest** or **Viewing turn N**
- **Ready** or **Busy** generation state

Selecting the turn/view controls opens **Turn History & State**. Select a turn card, then use the actions at the bottom of the dialog to inspect its state, jump to its scene, or restart/branch from an earlier turn.

## Story scene

An accepted scene can contain:

- The submitted action
- Narration
- Generated choices
- An optional collapsed roll outcome
- Optional generated artwork
- Provider-reported cost when the provider supplies it

Private mechanics, trigger reasons, scratchpads, parser diagnostics, and model reasoning are not story narration.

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

## Player controls

- **← Previous turn** and **Next turn →** browse accepted scenes.
- **Undo latest** rewinds the current campaign from its latest accepted boundary after confirmation.
- **Retry latest generation** is available for the applicable latest-generation recovery path.
- The turn editor accepts original Action or Story Direction input.
- Story Direction campaigns expose Story Direction only. Flexible Action
  campaigns can expose an Action/Story Direction selector, while Actions-only
  campaigns show a locked Action badge.
- The label, example text, helper message, and submit button follow the
  selected workflow.
- A character counter shows the remaining turn-input limit.

Story Direction remains selected for generated choices and custom suggestions
after save, reload, or navigation between the legacy and replacement players.

You cannot submit a new canonical turn while browsing an older scene. Return to the latest turn or use the explicit restart/branch workflow.

## Universal navigation

The slim navigation bar remains visible while you play:

**Dashboard** and **Story** form the primary destination group on the left side of the navigation. A divider separates them from the Story-specific Setup, Export, and About menus. The selected destination and open menu are highlighted without caret indicators.

- Select the themed logo or **Dashboard** to browse worlds and campaigns.
- **Story** returns to the active campaign, or opens the empty Story page when none is active.
- **Setup** groups provider, world, campaign, Import, Chronicle, and current-world controls.
- **Export** is Story-only and offers **Markdown** or **PDF with images**. Available scene illustrations are carried into the readable export.
- **About** displays application and release information.

The story-specific activity and turn controls remain in the player interface. **Setup → Current World Setup** is a read-only view of the campaign's pinned world version, character, premise, background, rules, statistics, and trackers.
