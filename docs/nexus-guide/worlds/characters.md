# Author world characters

Campaign creation requires a published version with at least one character in **Can start as**. A name is enough.

## AI-assisted character proposals

When the instance enables durable AI authoring, character proposals can be resumed and reviewed after a refresh or retry. Applying a reviewed proposal updates only the selected current world draft with its expected revision; it does not publish the world or alter campaign snapshots. Proposals expire after seven days of inactivity, and reading one does not extend retention. See [Durable AI authoring operations](../../runbooks/ai-authoring.md) for enablement and rollback behavior.

A request for a character also holds the details of the world. When both together are too long for the text model, the proposal can stop at once. Start a new one with a shorter description, or with a text model that has a larger context window.

Under **Resume AI Assist** in the character workspace, **Show saved character proposals** lists the proposals that are still available.

## Add manually

1. Open **Worlds**, select the world, and open **Characters**.
2. Open the **Add** menu of the list the character belongs to: **Can start as**, **Starts in the story** or **Available to the story**.
3. Select **Blank character**. The character workspace opens.
4. Go through the steps **Method**, **Identity**, **Story**, **Appearance**, **Mechanics** and **Review**. Only the name is needed. You can leave the rest empty.
5. Select **Add to world draft**. You can do this in any step.
6. Select **Save draft** on the world page.

To edit an existing character, select it in a list. You can change its name, narrative guidance, statistics and trackers on the world page. **Edit in character workspace** opens the whole profile.

Statistics and starting trackers remain separate from fiction. Moving a character out of **Can start as** hides its mechanics without discarding them. The character workspace shows imported source guidance as **Retained guidance**, which you cannot edit there. **Organize notes with AI…** in the **Story** step sorts it and your notes into the profile fields; in a new world it is available after the world is created.

Statistic notes, tracker starting values and the text under **When it changes** accept multiple lines. **Remove character** takes a character out of the draft, and **Undo removal** brings it back until you save.

## Generate a reviewed candidate

When a default text model is configured:

1. On the world's **Characters** page, open an **Add** menu and select **From a concept**. For an existing character, select **Edit in character workspace** and choose **AI-assisted**.
2. Enter a **Character concept**.
3. Select **Generate character**.
4. Review every populated field.
5. Select **Add to world draft** or **Keep changes**, then **Save draft** on the world page.

To rewrite only one part, open **Identity**, **Story** or **Appearance** and select **Refine with AI**. You see the current and the proposed text before you apply it.

The model fills in every identity, story and appearance field. What you write comes first, and it makes up a fitting detail for everything else, so check those details in the review. To leave something open, say so in the concept. If the first answer leaves fields empty, Infinite Quest asks the model once more for them. The same applies to supporting characters and to **Refine with AI**.

If you have a default [Auxiliary model](../providers/auxiliary.md), it writes the character. If it fails, or still leaves fields empty after the second request, the default text model writes the character from the start.

Generation never persists the candidate automatically. The request also uses the world as it is on the page, with unsaved changes. If generation cannot be validated, your concept and the character's fields remain available to review and retry; validated failures identify the affected stage or field and include a correlation ID. If the text provider is unavailable, check it under **Settings → Providers** before retrying.

## Complete an imported character

An import keeps every fact from its file, but often puts them all in one or two fields. The character workspace can build the complete character from them. You do not copy anything.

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

## Save a character

A character is saved in two steps. You can edit several characters and save them together, so the draft goes up by one revision and not by one for each character.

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

Published world characters are reusable starting canon. **Characters** in the story manages the campaign's Starting Character and supporting cast separately. Campaign corrections and discoveries do not edit the world draft or another campaign. Changing a world draft does not update existing campaign snapshots; publish a new version and [move the campaign](../campaigns/upgrade-world-version.md) when that is intended.

**Search characters** on the world page narrows all three lists at once. A world can have up to 1,000 characters.

## Three lists: who starts, who is in the story, who is available

A world's characters sit in three lists. The lists decide what a new campaign offers, and a character can sit in more than one.

| List | What it means in a new campaign |
| --- | --- |
| **Can start as** | Offered as **Player character**. Mechanics apply. |
| **Starts in the story** | Ticked by default in the starting cast, up to 30. |
| **Available to the story** | Offered in the starting cast, unticked. |

A character that is in Can start as and one of the story lists shows a **Both** badge in each list, and both entries open the same character. Every list has an **Add** menu with **Blank character** and **From a concept**, which uses AI generation. **Suggest a cast** at the top of the section suggests several supporting characters. See [Suggest a starting cast](#suggest-a-starting-cast).

To move a character between lists, open it in the character workspace and go to **Identity**. Under **Lists**, tick or clear **Can start as**, and choose **Starts in the story**, **Available to the story** or **Not in the story**. A note says what the move changes, for example that a character is no longer offered as a Starting Character. For a character in the story you can also tick **Always include in narrator context**. Mechanics are hidden, not deleted, when a character leaves Can start as, and they return unchanged if it moves back. A character must stay in at least one list.

### Before you publish

Publishing needs at least one character in **Can start as**. When it is empty, **Publish a new version** cannot be selected, and the page says "Add a character to Can start as before publishing". A character with only a name shows "Only a name so far" and a **Refine with AI** shortcut. This is a warning, and a name-only character can still start a campaign.

Names must be unique in a world, ignoring case and surrounding spaces. A second character with the same name is refused.

## Convert existing entities

A world can describe people as entities. To make characters of them:

1. On the world's **Characters** page, select **Make characters of entities**. The button appears when the draft has people among its entities that are not characters yet.
2. Tick the people. Each one shows what the character takes over and what stays only on the entity.
3. Give each a unique **Character name**. If you rename someone, you can keep the former name as another name.
4. Select **Make characters**, then **Save draft**.

The original entities and their relationships stay in place. The new characters go into **Available to the story**, so they are offered but not ticked by default in a new campaign. Shared names and aliases remain ambiguous for matching. To discard the conversion, leave the world without saving.

## Suggest a starting cast

Nexus can suggest supporting characters for the draft that is open, with its unsaved changes.

1. On the world's **Characters** page, select **Suggest a cast**.
2. Optionally say **What are you looking for?**, and set the **Number of characters (3 to 8)**.
3. Select **Suggest characters**. You get short ideas.
4. Change the ideas, and clear **Use this character** for those you do not want.
5. Select **Write the selected characters**.
6. Read them and select **Add to the draft**.
7. Select **Save draft** on the world page.

Under **What are you looking for?** you can name the people you want, such as "rivals at court". The model also receives the texts of the world and up to 100 names that are already in use. It does not receive stats, trackers or your notes. Sentences with dice, checks or other game mechanics are left out, and so is a sentence that tells the model to ignore its instructions. You can get fewer ideas than you asked for, because a name that the world already has is dropped.

**Stop** ends the work after the current character. You can try a single one again with **Write again**, or **Leave out** one. You can change the name here, and the rest after you add the character. The added characters go into **Starts in the story**, without stats or trackers. Save the world draft to keep them. Suggestions that you have not added last until the dialog closes or the page reloads, and closing it also stops the request that is running. You can always add characters by hand, also when the provider is offline.

**Requests:** one for the ideas and one for each character that is written. Your default [Auxiliary model](../providers/auxiliary.md) does them or, without one, the default text provider. Repairs and retries can raise that to four requests for each. If the Auxiliary model cannot do one of them, the default text provider does it, with up to four more. An OpenRouter preset with several fallback models can use more, because each model counts as a request.

## Review campaign discoveries and recorded facts

In the story, open **Characters**, then **Needs attention**. **Skip for now** defers an item for the current pass. **Dismiss** a discovery or an individual detail to suppress that exact source and proposal on later rescans. This does not ban a name: changed narration or evidence from another turn may appear again. Use **Dismissed** and **Undo** for dismissals made with this review workflow. Older detail dismissals still apply but are not listed or undoable there. Dismissals are operational and are not carried into branches or portable archives.

For an eligible supporting-character fact, open its source history and choose **Retract fact**. Review the before-and-after preview and confirm; an older value or conflict can appear, and an override can remain unchanged. Retracted facts remain in history with **Restore fact**, which previews the current result before confirming. Source narration invalidated by correction or rewind cannot be restored as a fact. Retractions are campaign edits preserved by supported archive, branch and transfer workflows. Explicit supersession remains in force. If a stale review or preview conflicts, reload or reopen it before trying again. Character removal and restoration remain subject to the server's lifecycle capability.
