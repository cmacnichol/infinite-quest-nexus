# Author world characters

Campaign creation requires a published version with at least one character in **Can start as**. A name is enough.

## AI-assisted character proposals

When the instance enables durable AI authoring, character proposals can be resumed and reviewed after a refresh or retry. Applying a reviewed proposal updates only the selected current world draft with its expected revision; it does not publish the world or alter campaign snapshots. Proposals expire after seven days of inactivity, and reading one does not extend retention. See [Durable AI authoring operations](../../runbooks/ai-authoring.md) for enablement and rollback behavior.

A request for a character also holds the details of the world. When both together are too long for the text model, the proposal can stop at once. Start a new one with a shorter description, or with a text model that has a larger context window.

## Add manually

1. Open **Mechanics & Characters**.
2. Select **+ Add character**.
3. In quick-create, enter **Character name**, and optionally add **Role** and **Personality**. A character needs only a name. Quick-create adds it to the list whose **Add** menu you used: **Can start as**, **Starts in the story** or **Available to the story**. Move it between lists later from its editor.
4. Select **Continue in detailed editor** for the full profile or mechanics. Continue keeps incomplete input and makes no save or provider request.
5. Select **Add to world draft** or **Apply to world draft** when ready.
6. Save the parent world form to persist the roster.

Existing characters open in the detailed editor. Use the section navigation to edit identity, personality and voice, appearance, current situation, history and notes, or mechanics. On narrow screens, use the **Section** selector and previous/next actions. **Preview sheet** displays the local draft; it is not a narrator prompt preview.

Statistics and starting trackers remain separate from fiction. Moving a character out of Can start as hides its mechanics without discarding them. If retained mechanics fail validation, the editor opens Mechanics and keeps it visible while you correct the fields. Imported source guidance remains read-only; **Organize notes with AI…** is in History and notes.

Statistic notes, tracker starting values and update rules accept multiple lines. Remove controls name the affected row. **Undo removal** restores the most recent removed row, including its position and imported details; another removal replaces that Undo, and applying or closing the editor clears it.

Cancel, Back and Escape use the unsaved-change decision. **Apply and leave** applies the character locally; the parent world still needs saving. Browser Back resolves the character draft before the parent world draft. After Apply, focus returns to the character’s roster action, or the roster heading if filters hide the character. Browser refresh or a crash does not recover unsaved manual edits.

## Generate a reviewed candidate

When an effective default text model is configured:

1. Expand **Draft a character with AI** in quick-create or the detailed editor's Overview.
2. Enter a **Character concept or prompt**.
3. Select **Generate character**.
4. Review every populated field.
5. Select **Add to world draft** or **Apply to world draft**, then save the parent world.

The model fills in every identity, story and appearance field. What you write comes first, and it makes up a fitting detail for everything else, so check those details in the review. To leave something open, say so in the prompt. If the first answer leaves fields empty, Infinite Quest asks the model once more for them. The same applies to supporting characters and to **Refine**.

If you have a default [Auxiliary model](../providers/auxiliary.md), it writes the character. If it fails, or still leaves fields empty after the second request, the default text model writes the character from the start.

Generation never persists the candidate automatically. Unsaved premise and canon editor values may guide the candidate as bounded generation-only context. If either is empty, Nexus shows **World context is incomplete** and requires **Go back** or **Generate anyway**. If generation cannot be validated, your prompt and candidate fields remain available to review and retry; validated failures identify the affected stage or field and include a correlation ID. If the text provider is unavailable, use **Provider Setup** to open `/nexus/#providers` before retrying.


## Complete an imported character

An import keeps every fact from its file, but often puts them all in one or two fields. The character workspace in the web interface at `/app/` can build the complete character from them. You do not copy anything.

1. Open the world, then **Characters**, and select the character.
2. Select **Edit in character workspace**. It opens on the **Method** step.
3. Leave **Use imported data** selected and select **Generate complete character**.
4. Wait. The finished character opens in the **Review** step by itself. Nothing is saved yet.
5. Review the result and select **Keep changes**.
6. Complete or edit more characters if you like. Then select **Save draft** on the world page.

- Only characters that came from an import have this option.
- The request uses the character as it was when you opened the workspace, together with the world's details.
- Every identity, story and appearance field is filled in. Where the import says nothing, the model writes a detail that fits. Check those details in the review.
- The name, statistics and trackers from the import do not change. If the import has no statistics or trackers, the model suggests some.
- The imported text stays with the character as **Retained guidance**.
- If the first answer leaves fields empty, Infinite Quest asks the model once more for them.
- Your default [Auxiliary model](../providers/auxiliary.md) does this too, and the default text model takes over if it cannot complete the character.

To give your own instructions instead, select **AI-assisted** and describe the changes.

If you typed something in the workspace while the character was written, your text stays. The **Review** step then says that the generated character is ready, and **Show the generated character** opens it.

## Save a character in the web interface

In the web interface at `/app/`, a character is saved in two steps. You can edit several characters and save them together, so the draft goes up by one revision and not by one for each character.

1. In the character workspace, select **Keep changes**, or **Add to world draft** for a new character. You can do this in any step. You do not have to go through all of them.
2. On the world page, edit more characters, or select **Save draft** to save everything.

Both pages show what is not saved:

- In the workspace, each step that you or the AI changed is marked **Not saved**, and the bar at the bottom says so.
- On the world page, each character that is not saved is marked **Not saved** in the lists. The bar at the bottom counts them, for example "Unsaved changes · 2 characters".

Characters that are marked **Not saved** on the world page are only in this browser tab. The browser asks before you close the tab, on the world page and in the character workspace. Moving between the two keeps your changes. JSON that you did not apply and values that are not valid cannot go along, so the world page asks you to apply, correct or discard them before it opens the workspace.

- If you changed the same character on the world page after you opened the workspace, nothing is replaced. Select **Use the reviewed character** to replace your version.
- A saved AI proposal stays available until you save the draft. If you lose the tab before that, open the workspace again and select **Show saved character proposals**.
- A reference photo is saved by itself, and raises the revision.
- In a new world, the character is saved when you create the world.

## World characters and campaign Characters

Published world characters are reusable starting canon. Story's **Characters** workspace manages the campaign's protagonist and supporting cast separately. Campaign corrections and discoveries do not edit the world draft or another campaign. Changing a world draft does not update existing campaign snapshots; publish and explicitly migrate when that is intended.


Characters that are only in the story lists need only a name and retain any mechanics if you later move them. For a character in Starts in the story, the character is ticked by default in a new campaign; the editor also offers whether it is always included in narrator context. Duplicate a roster entry to create an independent copy, and use the move controls to set order within a list. Existing characters stay in Can start as until moved. A world needs a character in Can start as before a campaign can start.

Search the roster by name, alias or role. Search narrows all three lists at once and does not change the authored order; clear the search to reorder characters. Summaries prefer personality, then background, then retained legacy guidance, and shorten only the displayed text. The roster limit remains 1,000 characters; a blocked addition keeps the new character draft open.

## Three lists: who starts, who is in the story, who is available

A world's characters sit in three lists. The lists decide what a new campaign offers, and a character can sit in more than one.

| List | What it means in a new campaign |
| --- | --- |
| **Can start as** | Offered in the Starting Character selector. Mechanics apply. |
| **Starts in the story** | Ticked by default in the starting cast, up to 30. |
| **Available to the story** | Offered in the starting cast, unticked. |

A character that is in Can start as and one of the story lists shows a **Both** badge in each list, and both cards open the same editor. Every list has an **Add** menu with **Blank character** and **From a concept**, which uses AI generation. **Starts in the story** also offers **Suggest cast** in Nexus. In web-next, **Suggest a cast** is a button at the top of the **Characters** section. See [Suggest a starting cast](#suggest-a-starting-cast).

Move a character between lists from its editor. The editor notes what the move changes, for example that a character is no longer offered as a Starting Character. Mechanics are hidden, not deleted, when a character leaves Can start as, and they return unchanged if it moves back. A character must stay in at least one list.

Nexus edits a world character in its own editor with the sections Identity, Appearance, Story, Mechanics (only for characters in Can start as) and Notes. The web-next world workspace shows the same three lists, with placement controls in the character workspace.

### Before you publish

Publishing needs at least one character in Can start as. When it is empty, Nexus disables **Publish** with the reason "Add a character to Can start as before publishing". A character with only a name shows "Only a name so far" and a **Refine with AI** shortcut. This is a warning, and a name-only character can still start a campaign. web-next shows the same checks as advice and has no Publish button.

Names must be unique in a world, ignoring case and surrounding spaces. Adding or saving a duplicate is refused with "Another character is already called {name}". Shared aliases only produce a warning.

## Convert existing entities

In **Mechanics & Characters**, select **Convert entities** when the draft contains unlinked people, NPCs, or character entities. Review the mapped guidance and properties that stay on the entity, select the people to convert, and give each a unique roster name. If you rename someone, choose whether to retain the former name as an alias. Shared names and aliases remain ambiguous for matching.

Conversion adds characters to the local world draft and leaves the original entities and their relationships in place. The new characters go into **Available to the story**, so they are offered but not ticked by default in a new campaign. Save the world to persist the conversion; close the draft without saving to discard it. You can edit the new characters and organize their guidance after saving the draft.

## Suggest a starting cast

Both world editors can suggest supporting characters for the draft that is open, with its unsaved changes. The steps are the same, and only the names of the buttons differ:

| Step | Nexus | web-next |
| --- | --- | --- |
| Open it | **Mechanics & Characters**, the **Add** menu of **Starts in the story**, **Suggest cast** | **Characters**, **Suggest a cast** |
| Ask for three to eight short ideas, with an optional direction | **Suggest seeds** | **Suggest characters** |
| Change the ideas, clear the ones you do not want, and have the rest written | **Expand selected** | **Write the selected characters** |
| Put the finished characters into the draft | **Add selected to draft** | **Add to the draft** |

The direction says which people you want, such as "rivals at court". The model also receives the texts of the world and up to 100 names that are already in use. It does not receive stats, trackers or your notes. Sentences with dice, checks or other game mechanics are left out, and so is a sentence that tells the model to ignore its instructions. You can get fewer ideas than you asked for, because a name that the world already has is dropped.

You can stop after the current character, try a single one again, or leave one out. Nexus also opens a finished suggestion in the character editor; web-next lets you change its name here and the rest after you add it. The added characters go into **Starts in the story**, without stats or trackers. Save the world draft to keep them. Suggestions that you have not added last until the dialog closes or the page reloads, and closing it also stops the request that is running. You can always add characters by hand, also when the provider is offline.

**Requests:** one for the ideas and one for each character that is written. Your default [Auxiliary model](../providers/auxiliary.md) does them or, without one, the default text provider. Repairs and retries can raise that to four requests for each. If the Auxiliary model cannot do one of them, the default text provider does it, with up to four more. An OpenRouter preset with several fallback models can use more, because each model counts as a request.

## Review campaign discoveries and recorded facts

In a campaign's Characters review, **Skip for now** defers an item for the current pass. Dismiss a discovery or an individual detail to suppress that exact source and proposal on later rescans. This does not ban a name: changed narration or evidence from another turn may appear again. Use **Dismissed** and Undo for dismissals made with this review workflow. Older detail dismissals still apply but are not listed or undoable there. Dismissals are operational and are not carried into branches or portable archives.

For an eligible supporting-character fact, open its source history and choose **Retract fact**. Review the before-and-after preview and confirm; an older value or conflict can appear, and an override can remain unchanged. Retracted facts remain in history with **Restore fact**, which previews the current result before confirming. Source narration invalidated by correction or rewind cannot be restored as a fact. Retractions are campaign edits preserved by supported archive, branch and transfer workflows. Explicit supersession remains in force. If a stale review or preview conflicts, reload or reopen it before trying again. Character removal and restoration remain subject to the server's lifecycle capability.
