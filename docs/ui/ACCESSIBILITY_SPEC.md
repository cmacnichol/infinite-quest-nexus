# Accessibility

**Target:** WCAG 2.2 level AA for every page, in every theme. The Story reader matters most, because people spend the most time there.

These rules hold for any design. They do not describe particular pages.

## Page structure

- Each page has one `<h1>` that names it, and real landmarks: `<header>`, `<nav>`, `<main>`.
- The page says in text which world, world version and campaign it shows. Position or color alone is not enough.
- After a change of page, focus moves to the new heading or a skip target.
- Tabs use the ARIA tabs pattern. Lists of values use real tables with header cells.

## Keyboard and focus

- Everything that works with a mouse works with a keyboard.
- Use native buttons, links and fields. An element with `role="button"` must also react to Enter and Space.
- Focus is always visible, with a contrast of at least 3:1 to its surroundings.
- A sticky bar or panel never covers the focused element.

## Dialogs and drawers

- Dialogs use the native `<dialog>` through `mountDialog()`, and have an accessible name.
- Focus moves into the dialog when it opens, stays inside, and returns to the opening control when it closes. Escape closes it.
- Drawers follow the same rules.

## Forms and errors

- Every field has a connected label. A placeholder does not replace it.
- Required fields are marked in text or by a symbol, and with `required` or `aria-required`.
- A field error stands next to its field, is connected with `aria-describedby`, sets `aria-invalid`, and is announced.
- When the server returns `issues`, show each one at its field where there is one.

## Status and progress

- Never show a status, a change or a comparison by color alone. Add text or a labelled icon.
- Announce routine progress politely, and only when the stage changes, not with every piece of streamed text.
- Announce failures at once, including a lost connection to a running job.

## Color, zoom and motion

- Text has a contrast of at least 4.5:1. Large text, icons and control borders have at least 3:1.
- At a width of 320 CSS pixels the page does not scroll sideways. A wide table may scroll inside its own box.
- At 200% zoom nothing is cut off.
- With `prefers-reduced-motion: reduce`, animations and transitions are off or immediate.

## Story text and pictures

- Story text can be selected and grows with browser zoom and the reading settings.
- Pictures have alternative text that says at least which turn and passage they belong to.

## Checks

- `tests/unit/web-next-theme.test.ts` checks the contrast of the main colors.
- Try new pages and dialogs with the keyboard alone, at 320 pixels and at 200% zoom.
- Try new Story reader functions with a screen reader.
