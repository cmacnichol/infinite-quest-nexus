# Turn input modes

There is no Auto input mode or classifier request. The campaign's **Play Mode**
decides which modes you can use.

## Story Action

A **Story Action** says what the player character attempts. The Story
Engine may assess uncertainty, resolve private mechanics, and narrate the
result. Include dialogue, priorities, and approach, but do not assert that an
uncertain outcome has already happened.

## Story Direction

Use a **Story Direction** when the entered events and details are requested
fiction for the next narration. The Story Engine treats the direction as
fiction to dramatize and then advances to its aftermath. Use it for directed
dialogue, reveals, arrivals, environmental changes, or a decided sequence.
World canon and corrected campaign continuity still constrain the request, so a
direction cannot make incompatible facts true. It guides the narration; it does
not promise every unspecified outcome.

Story Direction skips RPG assessment, event evaluation, and independent
semantic scene-coverage work. It preserves stored RPG data, event triggers,
and pending events without sending them into narration. World canon, campaign
state, corrected continuity, Chronicle retrieval, token budgets, validation,
and mechanics-leak prevention remain active.

The worker requires four distinct next directions and a distinct custom
suggestion. If only choices are invalid, it may perform one bounded
choice-only repair that preserves narration, state, facts, and authority. A
retry or reclaim uses the policy and prompt snapshot saved when the job was
queued.

## Play Mode

| Play Mode | Stored style | What you can enter |
| --- | --- | --- |
| **Game — Action only** | `action_only` | Story Action only. |
| **Game — Flexible** | `flexible_action` | Story Action at first. **Interpret prompt as** above the text box switches to Story Direction for a turn. |
| **Storyteller** | `flexible_scene` | Story Direction only. New jobs use the story-only workflow. |

You choose the **Play Mode** when you create a campaign, and can change it on the
campaign's **Story** page with **Save story behavior**. After the first turn you
can still switch between **Action only** and **Flexible**, but not between Game
and Storyteller. A change affects newly queued jobs after the save succeeds; it
does not convert an active, recoverable, or accepted job.

**Default Play Mode for new campaigns** under **Profile → User Profile** is
selected for you in a new campaign. Changing it never changes an existing
campaign or accepted turn.

Older persisted `flexible_auto` settings normalize to `flexible_action`.
Historical jobs retain their stored resolved input and policy compatibility
data; the active Auto classification path is retired.

## Context and portability

The editor and API accept up to 12,000 characters. The Story Engine retains the
complete input inside its protected request envelope or returns an explicit
budget error; it does not silently truncate submitted text.

The selected context budget and play mode are captured for every
queued job. Portable accepted-turn provenance retains only the policy version,
play mode, control style, and protocol identity. It excludes runtime prompt
snapshots, provider credentials, chains, and checkpoints.
