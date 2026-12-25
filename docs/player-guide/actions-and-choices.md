# Actions and choices

## Submit a generated choice

Select a choice beneath the current narration. By default, Infinite Quest
submits it immediately using the campaign's saved turn-control style. A choice
from a **Story Direction** campaign remains Story Direction after reload or
when the other player interface is used; it is not silently converted to an
Action.

To review or extend a choice before submitting it:

1. Open the user profile.
2. Clear **Auto-submit story turns when selecting a choice**.
3. Save the profile.

Selecting a choice now copies it into the composer. This preference controls
only automatic choice submission; it does not choose a turn-control style.

## Submit original text

In an **Action** campaign, start with **Action** and use the visible selector,
where offered, to explicitly submit a **Story Direction**. A **Story Direction**
campaign accepts Story Direction only. Enter the next move or direction, then
select **Continue story** or press Enter. Use Shift+Enter for a line break.

- **Action** describes what the character attempts. Existing mechanics may
  assess uncertain outcomes before narration.
- **Story Direction** describes the fiction that should occur next. It uses the
  story-only workflow: the worker preserves authoritative world and campaign
  context, but skips RPG assessment, event evaluation, and scene-coverage
  stages.

Neither input accepts hidden state, system instructions, or private mechanics.
See [Turn input modes](./turn-input-modes.md).

## Choose whose point of view to play

In a **Story Direction** campaign you can decide, turn by turn, which character
is "you". After the first accepted turn, **Point of view** appears above the
text box.

1. Choose a character. The text box asks what that character does.
2. Enter the direction and continue the story. The new turn is told to that
   character as "you".

The next turn keeps the same character until you choose someone else. The list
shows who led the latest turn, and where each character was last seen.

Choices under the latest turn were written for the character who led it, so
they are hidden while another character is selected. Text you typed stays.
Choose the first character again to bring the choices back.

**Who is in the list.** The Starting Character always is. Others are listed when
**Available as point of view** is ticked on their page in **Characters**. A
character who is dead or missing can still be chosen. If a character is only a
name so far, a notice says so, and the narrator invents the rest. Choose **Flesh
out** in the notice to fill in their page first.

**What the character brings.** The story uses their own profile, appearance and
last known situation, and new illustrations show them. The other characters,
including the one you started as, become part of the cast. The campaign still
has one shared memory. The narrator is told not to let a character know what
only someone else saw, but nothing enforces that, so a secret can slip.

**When you cannot change it.** The control says what is missing:

- Story Memory is off. Turn it on for the campaign.
- **Character tracking** is not set to **Track and use in story**.
- The server's administrator has turned character context off.

Campaigns that use Actions always follow the Starting Character.

**Replacing a turn.** Retrying or regenerating the latest turn keeps the
character who led it. To play that moment as someone else, rewind first, then
choose them.

If a character is removed, merged or no longer available, the next turn follows
the Starting Character and the control says so. See
[Recover a generation](./recovering-a-generation.md#the-point-of-view-character-is-no-longer-available)
if that happens while a turn is being written.

## While generation is busy

In web-next, the new turn has a page of its own from its first
word on, unless **Continuous reading** is on; then it is written below the
earlier turns. **Previous** goes back to the turn before it, and **Next** or
**Latest** returns to the turn being written. If it is cancelled or fails, the
last accepted turn comes back together with the text you sent.

The player disables competing turn submission while the durable job is active.
Refresh is safe: it reconnects to the same job instead of creating another.
Settings changes that would alter the campaign's turn-control style are
rejected until unresolved generation is resolved, so an in-flight job keeps its
frozen policy.
