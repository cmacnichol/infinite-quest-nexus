# Actions and choices

## Submit a suggestion

Select a suggestion beneath the latest narration. By default, Infinite Quest
submits it immediately, using the campaign's play mode. In a Storyteller
campaign a suggestion is always a **Story Direction**; it is not silently
converted to a **Story Action**.

To review or extend a suggestion before submitting it:

1. Open **Profile → User Profile**.
2. Clear **Submit turn choices automatically**. The change is saved at once.

Selecting a suggestion now adds it to the text box. You can select several, and
select one again to take it back out. This preference controls only automatic
submission; it does not choose a play mode.

## Submit original text

Write the next move or direction in the text box, then select **Continue Story**
or press Enter. Use Shift+Enter for a line break. The campaign's **Play Mode**
decides how your text is read:

- **Story Action** describes what the character attempts. Existing mechanics may
  assess uncertain outcomes before narration. Game campaigns use it.
- **Story Direction** describes the fiction that should occur next. It uses the
  story-only workflow: the worker preserves authoritative world and campaign
  context, but skips RPG assessment, event evaluation, and scene-coverage
  stages. Storyteller campaigns use it.

In a **Game — Flexible** campaign, **Interpret prompt as** above the text box
lets you choose between the two for a turn.

Neither input accepts hidden state, system instructions, or private mechanics.
See [Turn input modes](./turn-input-modes.md).

## Choose whose point of view to play

In a **Storyteller** campaign you can decide, turn by turn, which character
is "you". After the first accepted turn, **Point of view** appears above the
text box.

1. Choose a character. The text box asks what that character does.
2. Enter the direction and continue the story. The new turn is told to that
   character as "you".

The next turn keeps the same character until you choose someone else. The list
shows who led the latest turn, and where each character was last seen.

Suggestions under the latest turn were written for the character who led it, so
they are hidden while another character is selected. Text you typed stays.
Choose the first character again to bring the suggestions back.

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

- Story Memory is off. Choose a **Memory level** on the campaign's **Story**
  page.
- **Character tracking** is not set to **Track and use in story**.
- The server's administrator has turned character context off.

Game campaigns always follow the Starting Character.

**Replacing a turn.** **Retry Turn** keeps the
character who led it. To play that moment as someone else, rewind first, then
choose them.

If a character is removed, merged or no longer available, the next turn follows
the Starting Character and the control says so. See
[Recover a generation](./recovering-a-generation.md#the-point-of-view-character-is-no-longer-available)
if that happens while a turn is being written.

## While generation is busy

The new turn has a page of its own from its first word on, unless **Continue
reading through accepted turns** is on in your user profile; then it is written
below the earlier turns. **Previous** goes back to the turn before it, and **Next** or
**Latest** returns to the turn being written. If it is cancelled or fails, the
last accepted turn comes back together with the text you sent.

You cannot submit another turn while the durable job is active.
Refresh is safe: it reconnects to the same job instead of creating another.
Settings changes that would alter the campaign's play mode are
rejected until unresolved generation is resolved, so an in-flight job keeps its
frozen policy.
