# ADR 0066: The new interface at the start address

## Status

Accepted on 27 December 2026 for [issue 534](https://github.com/cmacnichol/infinite-quest-nexus/issues/534).

## Context

Nexus has two web interfaces. The old one (`apps/web`) was at `/nexus/` and `/story`, and the start address `/` forwarded there with a permanent redirect. The new one (`apps/web-next`) was at `/app/`. Release 1.0 shows people the new one, and [issue 543](https://github.com/cmacnichol/infinite-quest-nexus/issues/543) removes the old one later.

Browsers keep a permanent redirect for a long time. A browser that opened Nexus before asks for `/nexus/` and never for `/`.

## Decision

**`/` forwards to `/app/`, and every old address forwards to the page that took its place.** A link to a world, a campaign, a story, a turn or a settings page keeps its selection. The part of an address after `#` never reaches a server, but a browser keeps it across a redirect. So the server forwards `/nexus/`, and Home reads the rest and opens the right page.

**The redirects are temporary (302) and not stored.** When the old interface is gone, or if we have to go back, no browser remembers anything.

**The old interface stays at `/old/`,** and links inside it stay there. It is the way back until issue 543. The guides name it in one place only.

## What the old interface can do and the new one cannot

We compared every function on 2026-12-27. Playing, writing, publishing, importing, exporting and backing up are complete. These differences remain.

**To add before the old interface is removed:**

- **Activity Log.** The old story page shows the history of text and picture requests that the server keeps for 30 days, with search, older entries and a diagnostics file. The new one lists only exports of the current visit. Until then, use the old story page for it.
- **Why this image?** The old page shows why a library picture was chosen: score, threshold, method and evidence. The new one says in one sentence where a picture is from.
- **Picture jobs.** The old page shows the place in the queue and the time left, and can repeat one failed picture of any turn. The new one shows the percentage, and repeats one picture only on the latest turn. For older turns, **Pictures** makes all missing ones.
- **World characters.** The old editor can duplicate a character and change the order.
- **Check of a published version.** The old world page shows every finding of the server. The new one shows the first one, when a campaign is created.

**Left out on purpose, or small:**

- Current World Setup in the story is shorter. Genre, tone and background are in the world editor, and the character has a page of its own.
- One status text for the whole turn instead of five named steps, and one cost per turn instead of three. Costs by category are on the campaign page.
- No cost by provider on Home, and no world details window. A world opens in its editor.
- World search reads the title and the description, and not the genre and tone. The cards do not show version and date.
- The list of campaigns does not say that a newer world version exists. The campaign page does.
- The list of turns shows number and text. Date and search details are in the campaign under History.
- The image library has no filter for the current campaign or world.
- Suggesting a cast and turning entities into characters come after a new world is saved, not during its creation.
- The reading areas Standard, Wide and Full became one slider for the column width.
- The first action is not sent by itself after **Create and start**. The player selects **Begin Story**.

## What a browser keeps

Both interfaces read the same places in the browser for the theme, the reading settings, unsent drafts, the reading position, a turn that is being written, and an unfinished archive upload. Nothing of that is lost. Two things are: the note which story was open last, and browser errors in the old Activity Log. Until somebody opens a story, Home offers the campaign that was played last.

## Consequences

- Links and bookmarks that people made keep working until the old interface is removed. Issue 543 decides what happens to them then.
- An older version of Nexus serves the old interface at `/` again. Nothing has to be cleaned up before.
- A reverse proxy that has rules for `/nexus/` or `/story` still works. Rules that let only those paths through also need `/app/` and `/old/`.
