# Characters and statistics

The campaign's player character is selected when the campaign is created. Nexus copies that character into the campaign so later world-draft edits do not change an ongoing story.

## View the campaign character

Open **Setup** in the universal navigation and select **Current World Setup**. The read-only view includes:

- Character name and guidance
- RPG statistics
- Current trackers
- Pinned world and version
- Genre and tone
- Premise, background, and rules

## Mechanics privacy

The Story Engine can privately assess an action and resolve a typed mechanic. The player may see a concise roll outcome, but random values, targets, trigger reasons, diagnostics, and scratchpads remain outside narration, Chronicle memory, embeddings, and illustration prompts.

Retries reuse persisted private resolution where required; they do not reroll merely because narration needs recovery.

## Change the reusable character

World authors can revise characters in an editable world draft and publish a new version. That does not mutate existing campaign character snapshots. Moving a campaign to a new world version is an explicit Nexus management operation.


## Campaign Characters

Open **Characters** from Story to browse the Starting Character and supporting cast. Search by name or alias, or narrow the list to recent, pinned, ignored, or review-needed characters. Select a character to read its page and expand source evidence. The Starting Character has the same page as everyone else; supporting-character corrections remain separate from the Starting Character's profile.

Tracking runs after accepted story turns when enabled. A text mention is not proof that someone is present. When the story names someone clearly, such as a full name or alias that belongs to one character, the game links it to that character for you. Those links keep their sources. Open **Matched automatically** to see the newest ones, each with the passage, the character and the turn. It lists matches the game made and also matches you confirmed in review, as long as the name that confirmation taught is still held. Choose **Not this person** on a match to undo it. Undo removes only the linked evidence and keeps your corrections. The passage goes back to **Needs attention**, and any name you taught with that match is forgotten. If that match was the only reason a character was in the cast, the character leaves the cast, and you can bring them back by answering the passage again.

Open **Needs attention** to work through names the game was not sure about. Passages about the same name or likely person are grouped together, each with its quotes and a link to the turn. Every group asks **Who is this?** and offers three answers: **Same as {name}**, **New character** and **Not a character**. The game suggests an answer when the case is clear and leaves the group with nothing selected when it is not. Choose a character from the list to change a suggestion. **Accept** saves the selected answer. **Dismiss** hides the passage without adding a rule. **One at a time** opens the group's items in the detailed review. After **Dismiss** or **Not a character**, an **Undo** button stays on screen until your next answer. **Same as**, **New character** and **Accept all suggestions** have no Undo there. After a **Same as** answer, the character's page always offers **Not this person** for that match (marked "Confirmed by you"). **Matched automatically** lists it only when the answer taught a name that is still held. A character you made with **New character** can be removed from their page with **More actions**, **Remove**, where that is turned on.

**New character** opens a short form with the name filled in and the details from the story listed. Create the character, then finish their page the way you finish any other. **Not a character** hides the passage and adds the phrase to a list of phrases that are never suggested as new characters. The list is under **Not characters** in the campaign's character settings, where you can remove a phrase. It blocks only that exact phrase, and never a known name. **Accept all suggestions** saves every group that still shows its suggested answer in one step. It skips any group without a suggestion and any group whose answer you changed. A changed group keeps your choice, and you save it with its own **Accept**. The number on the button counts the groups it will save. The button never touches withheld details, character change proposals or conflicts. You settle unclear names yourself, one group at a time. If a passage cannot be saved, the rest still go ahead and the message says what was left.

Creating a separate character or attaching an identity does not automatically approve disputed details. Skip leaves the item undecided for another pass.

For a detail supported by the original narration, **Apply and next** accepts the proposed value as an observation from that turn. For example, accepting an older location does not replace a more recent location. Conflicting stable details can still require a decision. **Keep as override** explicitly sets the portrayal you want, even if the story later supplies a different value; clear that field's override in the editor to use discovered evidence again. **Dismiss detail** records no character fact. These choices affect this campaign, not the world version or previously accepted narration.

In character review, **Skip for now** only moves past an item for the current review session. **Dismiss** hides that proposed identity and its details for the same source; **Dismiss detail** hides just that proposed detail, including when you then attach or create the identity. Neither action deletes the story or bans a name. A different turn or corrected narration can produce new evidence to review. Open **Dismissed** and choose **Undo** to return a decision to pending review. Earlier dismissals made before this recovery workflow remain effective but cannot be listed or undone here. Dismissals are operational inbox decisions and do not travel with campaign archives or branches, so imported or branched history can be reviewed again.

**Learned aliases.** When you confirm that a name belongs to a character, the game can remember that exact name for later turns. It does not learn pronouns, names that belong to someone else, or a single word that is part of another character's name; it asks you again each time for those. A character's page lists their **Learned aliases**, each with the turn it came from. Choose **Remove** to forget one. That affects later turns only. Matches already made with that name stay, and you can undo them one at a time in **Matched automatically**.

**Character tracking and matching.** Each campaign decides how matching works. In Nexus, open the campaign's settings and choose the **Story behavior** tab. In the new web app, open the campaign's settings and find the section **Character tracking and matching**. Under **Character matching**, **Automatic when confident** makes clear matches for you and lets you undo them, and **Always ask** makes every new name wait for your answer. A change is saved at once and applies to turns from now on. Items already waiting stay in **Needs attention**. A campaign that was made before automatic matching, or imported from an older archive, shows a notice at the top of the Characters list until you choose. It says that characters are now matched automatically when the match is clear, for new turns only. Choose **Keep automatic** to accept that, or **Always ask** to turn it off. Either choice ends the notice. The notice waits until a story turn has finished before it saves; the settings section does not. Until you choose, the settings show **Automatic when confident** already selected, so the notice is the way to accept it. New campaigns start with **Automatic when confident**. If the server's administrator has turned automatic matching off, the campaign shows that, and only **Always ask** is available.

You can change these settings while a story turn is being written, because they apply only to later turns. Answering a group, undoing a match, and removing a Learned alias are blocked until the turn ends, and the screen says so. Answers need character editing to be turned on for the installation. Without it, **Characters** opens only the Starting Character's page.

If a fact preview or confirmation says the story or character changed, choose **Reload character** to refresh the current character, then review the fact again.

Tracking progress and review progress are separate. When tracking has a gap, open recovery to see the affected turn and reason. Retry failed work when appropriate, resume a paused scan, or preview the suggested missing range. Check the estimate before starting; completed work is preserved. Opening recovery or reviewing a character does not call the text provider.

Use **Likely included for this input** to estimate which characters fit the current story context. Enter the intended story input and refresh the estimate. It explains selection and omissions within the available budget without sending a model request. Refresh after the story or characters change; later routing and action assessment can change the final selection.

## Edit a campaign character

In Nexus, open the campaign and choose **Characters**. The Story page and the story view of the new web app have a **Characters** button too. Search for a character, open their page, and choose **Edit** in the section you want to change. The Starting Character opens on the same page as everyone else. **Open in Story** opens the same character in the Story panel, where you can inspect sources and review matches.

Nexus opens existing characters in a full-screen editor. Navigate by section in the left rail, or use the **Section** selector and previous/next buttons on a narrow screen. **Preview sheet** shows your local values without making a model request. The character name, destination and save action remain visible. Story keeps its existing panel presentation.

Creating a manual supporting character starts with a quick form for Name, Role and Personality. **Continue in detailed editor** retains those entries and opens the existing supporting profile fields without creating a record. **Create campaign character** performs the explicit create. Supporting characters keep their current smaller field set; world-seeded characters retain their full authored profile and field-authority controls.

**Save character** writes only to this campaign. An unchanged existing character has Save disabled. Cancel, Back and Escape offer a decision for unsaved edits. If saving fails, keep the editor open and retry or compare the latest version; reapply preserves your changes against that version. Manual drafts do not survive a browser reload or crash.

For a supporting character copied from the world, **World canon** marks a value that the story cannot replace. Editing it affects only this campaign. **Reset to world value** restores the original copy. Resetting the character’s identity restores the roster name and aliases together. A field labeled **Added for this campaign** can be cleared so the story can fill it again.

Goals, location, condition and current clothing update with the story. **Use discovered value** releases a hand edit. **Restore authored goals** returns to the world goals until a later observation changes them. **Observed in story** is separate from the authored appearance. Clearing that line hides it until you release the override.

When presets are enabled, **Add from world** shows eligible characters in the campaign’s pinned world version. Review the proposed changes before adding a new character or applying a profile to an existing one. A detached match can receive a fresh copy on the same cast record. The Sources and edit history section keeps earlier edits.

Save and reset actions are available again after pending or recoverable generation is resolved. Keep the editor open to retain your draft.

On the Nexus campaign page, **Check generation status** refreshes a lock. Sources and history contain evidence review and campaign options. Reset, Clear, Restore authored goals and Use discovered value change the local draft; save explicitly to commit them. Entering a lifecycle preview from a dirty editor requires saving or explicitly discarding those edits first; **Keep editing** retains them.

## Draft a character from story evidence

Open a companion or supporting character from **Characters**. When the character has an eligible citation and generation is idle, **Draft from story** can suggest details for blank fields. You can give the campaign text model a direction. Review each suggestion alongside its current value, quoted passage and turn link. **Creative guidance** identifies optional writing guidance without a factual citation.

**Apply selected suggestions** fills the local draft. **Save character** records your selections as hand edits. If the cited narration changes before saving, the editor keeps your draft and asks you to review fresh evidence. You can also enter your own details directly.

## Manage a campaign character

Open **Characters** in Story or on the Nexus campaign page, then select a supporting character. When lifecycle operations are enabled, the sheet offers the following actions.

- **Merge with another character** lets you find a duplicate, compare both records and choose the aliases and conflicting field values to keep. The preview identifies the surviving character. Choose **Confirm merge** to combine their histories. **Undo merge** previews the two restored identities and preserves later independent edits. If restoring the originals would put the surviving character over 20 aliases, choose which aliases to keep before confirming Undo. If another active merge depends on this one, undo that later merge first.
- **Remove** hides the character from the normal roster, narrator context and Chronicle catalog. The character keeps their history and reserves their name for matching. Choose the **Removed** filter and select **Restore** to return them to the cast. If a new character’s name or alias matches a removed character, the editor offers to restore the existing record. Ignore remains available for a visible character you want to exclude from narrator context.
- **Add to world draft** opens a choice of active worlds. Review the destination fields, select Add or Replace, and choose one source where several values could fill a field. Add requires a name. Replace can update the original world roster entry even after a rename, or an entry with the same name. It preserves unticked fields and the target's mechanics. **Confirm draft change** updates the draft. Publish it when you want the character available for future campaigns.

If removal is disabled on the server, the sheet explains that removal and restoration are unavailable; existing removed characters remain readable.

These actions require an idle campaign. If the campaign or world draft changes during review, refresh the preview and check the new values before confirming.
