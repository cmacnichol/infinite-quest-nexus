# Characters and statistics

The campaign's player character is selected when the campaign is created. Nexus copies that character into the campaign so later world-draft edits do not change an ongoing story.

## View the campaign character

On the Story page, open **Setup** in the top navigation and select **Current World Setup**. The read-only view includes:

- Character name and guidance
- RPG statistics, in Game campaigns
- Pinned world and version
- Genre and tone
- Premise, background, and rules

In the new web app, **Current World Setup** is in the campaign tools of the story view. It is shorter: the world and version, the premise, the rules, and the names of the characters you could have started as. To read your character there, open **Characters**.

## Mechanics privacy

The Story Engine can privately assess an action and resolve a typed mechanic. The player may see a concise roll outcome, but random values, targets, trigger reasons, diagnostics, and scratchpads remain outside narration, Chronicle memory, embeddings, and illustration prompts.

Retries reuse persisted private resolution where required; they do not reroll merely because narration needs recovery.

## Change the reusable character

World authors can revise characters in an editable world draft and publish a new version. That does not mutate existing campaign character snapshots. Moving a campaign to a new world version is an explicit Nexus management operation.


## Campaign Characters

Open **Characters** from Story to browse the Starting Character and supporting cast. Search by name or alias, or narrow the list with the buttons under the search box: **All**, **Recent**, **Pinned**, **Needs review**, **Conflicts** and **Ignored**. Some installations also show **Removed**. Select a character to read its page. On the Story page and in the new web app, open **Sources and edit history** at the bottom of a supporting character's page to see the passages behind it. The Starting Character has the same page as everyone else; supporting-character corrections remain separate from the Starting Character's profile.

Tracking runs after accepted story turns when enabled. A text mention is not proof that someone is present. When the story names someone clearly, such as a full name or alias that belongs to one character, the game links it to that character for you. Those links keep their sources. Open **Matched automatically** to see the newest ones, each with the passage, the character and the turn. It lists matches the game made and also matches you confirmed in review, as long as the name that confirmation taught is still held. Choose **Not this person** on a match to undo it. Undo removes only the linked evidence and keeps your corrections. The passage goes back to **Needs attention**, and any name you taught with that match is forgotten. If that match was the only reason a character was in the cast, the character leaves the cast, and you can bring them back by answering the passage again.

Open **Needs attention** to work through names the game was not sure about. Passages about the same name or likely person are grouped together, each with its quotes and a link to the turn. Every group asks **Who is this?** and offers three answers: **Same as {name}**, **New character** and **Not a character**. The game suggests an answer when the case is clear and leaves the group with nothing selected when it is not. Choose a character from the list to change a suggestion. **Accept** saves the selected answer. **Dismiss** hides the passage without adding a rule. **One at a time** opens the group's items in the detailed review. After **Dismiss** or **Not a character**, an **Undo** button stays on screen until your next answer. **Same as**, **New character** and **Accept all suggestions** have no Undo there. After a **Same as** answer, the character's page always offers **Not this person** for that match (marked "Confirmed by you"). **Matched automatically** lists it only when the answer taught a name that is still held. A character you made with **New character** can be removed from their page with **More actions**, **Remove**, where that is turned on.

**New character** opens a short form with the name filled in and the details from the story listed. Create the character, then finish their page the way you finish any other. **Not a character** hides the passage and adds the phrase to a list of phrases that are never suggested as new characters. The list is under **Not characters** in the campaign's character settings, where you can remove a phrase. It blocks only that exact phrase, and never a known name. **Accept all suggestions** saves every group that still shows its suggested answer in one step. It skips any group without a suggestion and any group whose answer you changed. A changed group keeps your choice, and you save it with its own **Accept**. The number on the button counts the groups it will save. The button never touches withheld details, character change proposals or conflicts. You settle unclear names yourself, one group at a time. If a passage cannot be saved, the rest still go ahead and the message says what was left.

Creating a separate character or attaching an identity does not automatically approve disputed details. **Skip for now** leaves the item undecided for another pass.

For a detail supported by the original narration, **Apply and next** accepts the proposed value as an observation from that turn. For example, accepting an older location does not replace a more recent location. Conflicting stable details can still require a decision. To choose the value yourself, open **Set an override**, change the text if you want, and choose **Keep as override**. The story does not replace an override, except for goals, location, condition, current clothing and status, which a later turn can still update. To drop an override, choose **Edit** in that section of the character's page and use the button under the field, such as **Use discovered value**. **Dismiss detail** records no character fact. These choices affect this campaign, not the world version or previously accepted narration.

In character review, **Skip for now** only moves past an item for the current review session. **Dismiss** hides that proposed identity and its details for the same source; **Dismiss detail** hides just that proposed detail, including when you then attach or create the identity. Neither action deletes the story or bans a name. A different turn or corrected narration can produce new evidence to review. Open **Dismissed** and choose **Undo** to return a decision to pending review. Earlier dismissals made before this recovery workflow remain effective but cannot be listed or undone here. Dismissals are operational inbox decisions and do not travel with campaign archives or branches, so imported or branched history can be reviewed again.

**Learned aliases.** When you confirm that a name belongs to a character, the game can remember that exact name for later turns. It does not learn pronouns, names that belong to someone else, or a single word that is part of another character's name; it asks you again each time for those. A character's page lists their **Learned aliases**, each with the turn it came from. Choose **Remove** to forget one. That affects later turns only. Matches already made with that name stay, and you can undo them one at a time in **Matched automatically**.

**Character tracking and matching.** Each campaign decides how matching works. In Nexus, open the campaign's settings and choose the **Story behavior** tab. In the new web app, open the campaign's settings and find the section **Character tracking and matching**. Under **Character matching**, **Automatic when confident** makes clear matches for you and lets you undo them, and **Always ask** makes every new name wait for your answer. A change is saved at once and applies to turns from now on. Items already waiting stay in **Needs attention**. A campaign that was made before automatic matching, or imported from an older archive, shows a notice at the top of the Characters list until you choose. It says that characters are now matched automatically when the match is clear, for new turns only. Choose **Keep automatic** to accept that, or **Always ask** to turn it off. Either choice ends the notice. The notice waits until a story turn has finished before it saves; the settings section does not. Until you choose, the settings show **Automatic when confident** already selected, so the notice is the way to accept it. New campaigns start with **Automatic when confident**. If the server's administrator has turned automatic matching off, the campaign shows that, and only **Always ask** is available.

**Tracking provider** chooses who reads the story for characters, in new turns and in scans of earlier turns. Your story is still written by the story provider.

- **Default** uses your [Auxiliary model](../nexus-guide/providers/auxiliary.md) if there is one that can do it, and otherwise the model that writes the story. The list and the text below it name the model. If the Auxiliary model cannot read a turn, the story model reads that turn.
- **Story provider** always uses the model that writes the story.
- One of your text providers does it alone. No other provider gets the text in its place.

If the default says that your Auxiliary model cannot track characters, it also says why. Choose **Check again** after you changed something. If a provider that you chose is turned off, the list shows it as unavailable and new turns are not tracked until you turn it on or choose another one. Some installations do not show this setting.

OpenAI, OpenAI-compatible and OpenRouter text profiles can track characters. With an OpenAI or OpenAI-compatible profile the game checks by itself whether the model can do it: it sends the model a short made-up text and looks at the answer. It does this once for each model and settings, and again after 30 days. With OpenRouter, choose a preset, or ask your operator to check the model. If a model cannot be used, **Tracking and tools** says why and what you can do, such as choosing another model under **Tracking provider**. A tracking failure leaves your accepted story intact.

You can change these settings while a story turn is being written, because they apply only to later turns. Answering a group, undoing a match, and removing a Learned alias are blocked until the turn ends, and the screen says so. Answers need character editing to be turned on for the installation. Without it, **Characters** opens only the Starting Character's page.

**Sources and edit history** lists each fact the story gave for a character. **Retract fact** stops using one, and **Restore fact** brings it back. Both show the value before and after, and ask you to confirm. If a fact preview or confirmation says the story or character changed, choose **Reload character** to refresh the current character, then review the fact again.

Tracking progress and review progress are separate. When some turns are not tracked, the top of the Characters list says which ones. Choose **Retry character tracking** or **Open tracking recovery** if the list offers it. Open **Tracking and tools** for the reason. Opening it or reviewing a character does not call the text provider.

The same place shows how many facts tracking found in the latest 20 turns, how many it recorded, how many wait for your review and how many it did not use. Changes of clothes have their own line. A fact is not used when the story does not state it clearly enough.

### Earlier story

If a campaign has turns that were never read for characters, such as an imported story, the game reads them by itself while you play. This happens in campaigns that you opened or played in the last week and that track characters. In the new web app, the top of the Characters list says how far it is, and **Tracking and tools** says it too:

- **Read the earlier story** starts it in a campaign that you have not played for a while, or that you cancelled.
- If the provider does not answer, the game waits and tries again. If the model cannot track characters, the game says why and tries again later. **Try again now** does it at once.
- **Details, or choose turns yourself** holds the controls for one scan: pause and resume it, cancel it, retry failed turns, or preview and start a range of your own. After **Cancel**, the game does not start by itself again until you start it.

Every turn is sent to the model that tracks characters once, and to the story model as well if the Auxiliary model could not read it, so a long story can take a while and can cost money with a paid provider. To prevent it, set the campaign's character tracking to **Off**, or cancel the scan.

On the Story page and in the new web app, **Likely included for this input** under **Tracking and tools** estimates which characters fit the current story context. Enter the intended story input and choose **Refresh estimate**. It explains selection and omissions within the available budget without sending a model request. Refresh after the story or characters change; later routing and action assessment can change the final selection.

## Edit a campaign character

In Nexus, open the campaign and choose **Characters**. The Story page and the story view of the new web app have a **Characters** button too. All three open the same list and the same character pages. Nexus leaves out **Sources and edit history**, **Likely included for this input** and **Scan earlier story**. Choose **Open in Story** on a character's page in Nexus to open the same character on the Story page, which has all three.

A character's page has these sections:

- **Appearance**: how the character looks.
- **Story**: personality, voice, goals, background, and the current situation, such as location, condition, clothing and status.
- **Identity**: name, aliases, pronouns and role. In Storyteller campaigns it also shows **Available as point of view**, which is always on for the Starting Character. A character with it ticked can be [chosen for a turn](./actions-and-choices.md#choose-whose-point-of-view-to-play).
- **Campaign stats**: the Starting Character's statistics, in Game campaigns only. You cannot edit them here.
- **Notes**: other notes, for the Starting Character and characters from the world.

Choose **Edit** in the section you want to change, then **Save** or **Cancel**. You edit one section at a time. Changes apply only to this campaign. After a save, **Undo** stays beside the message for about 30 seconds, unless the character changes again first.

If you leave a section with unsaved changes, the page asks whether to **Discard changes** or **Keep editing**. Unsaved changes do not survive a browser reload or crash. If the character changed somewhere else, your text is kept. Choose **Compare latest** to see the latest value under your own, then save again.

In the list, **Point of view** marks the character the next turn follows, and **Started as** marks your Starting Character. If you untick **Available as point of view** on the current character, the page asks first and says who the next turn follows instead. Earlier turns do not change.

### Your edits and the story

Labels on the page show where a value came from. **Your edit** and **From story** include the turn. **Unverified claim** marks something that was said but not confirmed. **Conflict** means the story gives different values: choose **Edit**, then **Use this** beside the right one, and save.

Goals, location, condition, current clothing and status follow the story. You can edit them, and a later turn can replace your edit. The page then says which edit was replaced. [Dead](#dead-missing-or-departed) is the exception. Your edits to a supporting character's other details stay until you change or clear them. If the story later says something different, the page shows **Story differs** with the story's value.

**Current clothing** is the whole outfit. When the story says that somebody hangs up a cloak or puts on a jacket, tracking changes that part and keeps the rest. Until the first change it uses the usual clothing under **Appearance**. If the story changes clothes without saying into what, the outfit stays as it was. Write the clothing yourself when it matters for the next pictures.

If a detail from the story is wrong, choose **This is wrong** under it. The page shows what the field will say afterwards. Choose **Confirm** to go ahead. This is available for supporting characters, when the detail can be withdrawn.

To drop an edit, choose **Edit** in that section and use the button under the field. The button depends on the field:

- **Use story value** or **Use discovered value** goes back to what the story says.
- **Clear my edit** empties the field when the story has no value for it.
- **Reset to world** restores the world's value, for a character that came from the world. Under the name or aliases, it restores both together. If the world left the field blank, the field becomes blank and the story can fill it.
- **Restore authored goals** returns to the goals from the world until a later turn changes them.

These buttons save at once. You do not need to choose **Save**.

For a character that came from the world, the **Appearance** section also has a field named **Observed in story**. It holds what the story has said about their looks, separate from the world's own description.

The story fills the separate appearance fields, such as hair, eyes and build. A character from before these fields existed can also show **Other visual details (older text)**. You can read that text but not change it. Choose **Edit** and then **Remove this text** when the other fields cover it. **Undo** brings it back.

### Dead, missing or departed

When the narration says that someone died, went missing, left for good or came back, the game records it as the character's **Status**. The page shows the turn and the sentence it came from. A character without a recorded status shows none.

- **To set or change a status,** choose **Edit** in the **Story** section. A later turn can replace your choice, except that the story never takes back **Dead** by itself.
- **If someone in the story only says that a character is dead,** or if a dead character seems to be alive again, **Needs attention** asks you. **Set status to** saves your answer as your own edit. *Accept all suggestions* does not answer these.
- **The narrator is told about status.** A dead or departed character is left out of what the narrator reads unless your direction, the current scene or an open plot thread involves them. Pinning them does not change this. **Likely included for this input** shows who is left out and why.
- **If your point-of-view character dies,** the story does not end by itself. You decide how it goes on, or choose someone else to follow.

The game records status in new turns. It does not go back to turns it has already read, and **Scan earlier story** skips those turns too. Set the status yourself for someone who died earlier.

### Add a character

Choose **Add character** in the list, enter a name, and choose **Save character**. Only the name is required. The new character's page opens, and you add the rest there, one section at a time.

Where it is turned on, **Add from world** lists characters from the campaign's world version that you can still add. Choose one under **World character** and review the changes. **Always include in context** pins a new character. Choose **Add to campaign** to finish. If someone in the campaign already matches, choose that character and then **Apply world profile to** them instead. Their campaign name and aliases stay.

**New character for this scene** suggests up to four people who could join the current scene. You can write a direction first. It makes one call to your text provider, and sometimes a second call to repair the answer. Choose **Add** beside one of them. The new character is pinned, so the narrator knows about them, and the pin ends when the story first mentions them. Choose **Pin** or **Unpin** yourself to keep it your way. Adding someone does not write them into your next turn, so mention them in your direction if you want them to appear now.

### While a turn is being written

You cannot save character changes while a story turn is being written or is waiting for you to recover it. The page says so and turns off its editing buttons. Keep the page open to keep what you typed. The Story page and the new web app notice when the turn is finished. In Nexus, choose **Check again**.

### Organize the Starting Character

**Organize with AI** is on the Starting Character's page. It asks the campaign's [Auxiliary model](../nexus-guide/providers/auxiliary.md) or, without one, its story model to sort the character's existing notes and details into the right fields. Review each proposal beside the existing value, untick any you do not want, and choose **Apply selected**. This saves the ticked proposals at once. **Cancel** changes nothing.

## Flesh out a character

**Flesh out** fills in what a character does not have yet, such as personality, background and appearance. It does the same for a character of your story as **Generate complete character** does in a world. It is at the top of each character's page, also the Starting Character's. Each time you ask, it makes one call to your text provider, and a second call if fields are missing or the answer cannot be read.

1. Choose **Flesh out**. You can write a **Direction (optional)**, such as "older than they look".
2. Choose **Generate complete character**. Every blank field gets a value, and what is already filled in stays as it is. Goals, **Other guidance** and **Other visual details** may stay empty.
3. Review the values. All of them start ticked. **From the story** marks a value that a passage states, with its quote and turn below it. **Suggested** marks a value that the model invented. If a field got no usable value, **Still empty** names it.
4. Clear what you do not want, change the text if you like, and choose **Save selected**. **Clear all** and **Select all** change every tick at once.

Nothing is saved before that. The saved values are your own edits, and one **Undo** takes back all of them.

### Auto flesh out

The game can ask for these suggestions by itself when a new character joins the campaign.

- **For the whole campaign,** turn on **Auto flesh out for new characters** in the campaign's character settings, next to **Character matching**. It is off at first. The same place shows how many automatic calls the campaign has made.
- **For one character,** use **Auto flesh out** on their page.
- **What it costs.** It makes one call for each character, and never a second one, also if the call fails or you turn it off and on again.
- **Who gets it.** It covers characters that the story introduces and characters that you add. A character found in the earlier story gets it when the reading is finished. It does not cover the Starting Character or characters from the world, because their details are already written.

Because it never makes a second call, an automatic run can leave fields blank. Save or dismiss its suggestions, and then use **Flesh out** to fill the rest.

An automatic run never changes a character. **Needs attention** lists it under **Suggested details**, and the character's page shows **Review suggestions**. Save the ones you want, or choose **Dismiss suggestions**. *Accept all suggestions* does not answer these.

## Reference photos

Each character can have a photo. It helps you recognize them on their card, on their page and in the point-of-view selector. The story and the illustrations do not use it. Open the character's page and go to **Reference photo**:

- **Upload photo** takes a PNG, JPEG or WebP picture of up to 10 MB. Hidden information in the file, such as where it was taken, is removed.
- **Choose from library** uses a picture that is already in your image library.
- **Generate** asks your image provider for a portrait from the character's appearance. Without an appearance, the picture is a guess, and the game asks you first. You can go on playing while it is made.
- **Remove photo** shows the initials again.

**Earlier photos** keeps the ones you replaced or removed. Choose one to bring it back. Going back to an earlier turn does not change a photo.

### Auto photo

Every new character gets a portrait by itself, if you have an image provider. That covers the Starting Character of a new campaign, characters that come from the world without a photo, characters that the story introduces and characters that you add. When the earlier story has been read, the characters found there get one, and so does the Starting Character if they never had a photo.

- **If nobody has described the character yet,** the picture shows only what is known, such as the role and the kind of world. When the story or you describe the appearance later, the game makes the portrait again, once. It does not replace a photo that you chose yourself.
- **For the whole campaign,** turn **Auto photo for new characters** on or off in the campaign's character settings. It is on at first. In a campaign from before this was added it is off only if you had turned it off, or had turned on **Auto flesh out** without it.
- **For one character,** use **Auto photo** on their page. This also gives a portrait to a character that joined before.
- **What it costs.** It makes one picture for each character, or two if the first one was made without a description. A picture that fails is not made again by itself; use **Generate**. If the image provider was switched off, the game tries again for about an hour, and later when the story mentions the character again. It does nothing for a character that has a photo. Pictures for the story are made first.

### Photos in a world

World characters can have a photo too. Open the world's draft, save it once if the character is new, and use **Reference photo** there. The photo is saved at once. A campaign gets the photo that was published with its world version. Changing it in the campaign does not change the world.

## Manage a campaign character

Open **Characters**, then select a supporting character. **Pin** at the top of the page gives the character priority when the game chooses who to tell the narrator about, and **Unpin** stops that. The other actions are under **More actions**. The Starting Character has none of these actions. **Ignore** keeps a character out of the narrator's context without removing them, and **Stop ignoring** reverses it. You can find ignored characters with the **Ignored** filter.

Where they are turned on for the installation, **More actions** also offers the following:

- **Merge** joins two records of the same person. Under **Character to keep**, choose which one stays, then find the other character. Compare both records and choose the aliases and conflicting values to keep. **Confirm merge** combines their histories. To reverse it, open the character that was kept and choose **Undo merge** near the bottom of the page. Review the two restored characters and choose **Confirm undo merge**. Later separate edits are kept. If the kept character would have more than 20 aliases, choose which to keep first. If another merge depends on this one, undo that later merge first.
- **Remove** takes the character out of the list, the narrator's context and the Chronicle catalog. Choose **Confirm remove** to go ahead. The character keeps their history, and their name stays reserved. To bring them back, choose the **Removed** filter, open the character, choose **More actions**, **Restore**, and then **Restore character**. You cannot add a new character with a removed character's name or alias, so restore the old one instead.
- **Add to world draft** copies the character to a world you are editing. Choose the **World draft** and then **Review fields**. Under **Destination**, choose **Add as new** or replace a matching character. Tick the fields to copy, and choose one source where several values could fill a field. A field that a world character cannot hold says why, and cannot be ticked. A new character needs a name. Replacing keeps the fields you did not tick and the world character's mechanics. **Confirm draft change** updates the draft. Publish it when you want the character available for future campaigns.

If these actions are turned off for the installation, **More actions** does not show them. Characters that were already removed can still be read.

These actions also wait for a story turn to finish. If the campaign or world draft changes while you review, choose **Refresh preview** where it is offered and check the new values before confirming.
