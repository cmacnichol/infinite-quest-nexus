# Web Awesome maintenance

Web Awesome supplies the controls of the `/app/` interface. There is no build flag and no second renderer. It does not apply to `/nexus/` or the legacy `/story/:campaignId`, which take bug fixes only until `/app/` replaces them. Do not describe a build, browser, PostgreSQL, provider, visual, or release gate as passed unless its actual evidence is recorded in [the acceptance record](web-awesome-quiet-leaf-acceptance.md).

The Story layout follows the Nexus reader: one sticky turn bar, the player action on one line, then the prose, with pictures beside their passages. It replaced the earlier Quiet Leaf layout, so layout findings in the acceptance record describe the old one.

## Change map

The module foundation consists of the pinned loader and same-origin icon adapter in `src/ui/`, the semantic token/vendor-theme boundary in `src/theme/` and `src/ui/web-awesome-theme.css`, the standard controls in `src/ui/controls.ts`, `src/ui/menu.ts` and `src/ui/dialog.ts`, small typed Story controls in `src/story/ui/`, and browser/profile preference modules in `src/preferences/`. Story orchestration stays in the existing page/model. A future design pass can change tokens and component/layout styles without replacing generation workflows or adopting another framework.

| Future change | Primary edit | Required proof |
| --- | --- | --- |
| Palette, typography, spacing, shape | `apps/web-next/src/theme/tokens.css` | Contrast plus light/dark catalogue |
| Vendor mapping/state appearance | `apps/web-next/src/ui/web-awesome-theme.css` | Core states plus CSP browser suite |
| Story layout | `apps/web-next/src/story/reader/reader.css`, `apps/web-next/src/story/ui/composer.css` | Responsive screenshots, widths, auto-grow |
| Story dialogs (history, retry, response editor) | `apps/web-next/src/story/dialogs/` | Unit test plus actual browser interaction |
| A reading theme inside a page with the other theme | `[data-reader-theme]` in `tokens.css` and `web-awesome-theme.css` | The contrast tests in `web-next-reader.e2e.test.ts` |
| Any button, field, select, choice, menu or dialog | `apps/web-next/src/ui/controls.ts`, `menu.ts`, `dialog.ts` | Unit test plus actual browser interaction |
| A gap in Core's own behavior | `apps/web-next/src/ui/web-awesome-behavior.ts` | Browser test that fails without the fix |
| One Story control's behavior | Its `apps/web-next/src/story/ui/` module | Focused RED/GREEN plus actual browser interaction |
| Global preference | Existing `apps/web-next/src/preferences/` modules | Local/server separation, storage failure, lifecycle |
| Core upgrade | Exact package pin plus icon plugin/declarations | Lockfile review, G1, browser matrix, bundle delta |

## Working rules

Application semantic tokens are the design authority. Change `tokens.css` first; map any necessary Core token in the single `web-awesome-theme.css` adapter. Use only documented public CSS parts (for example, the existing `wa-button::part(button)` and form-control parts). Do not target a Core shadow tree, copy vendor CSS into a page, or add duplicate per-page overrides for a component state.

Import an individual Core component in `apps/web-next/src/ui/web-awesome.ts` only when an owned feature uses it. Retain typed event/callback interfaces at the owning module boundary rather than passing untyped DOM detail through Story or preference code. A mount function owns every listener, subscription, and child surface it creates, and its `dispose()` must remove or unsubscribe them. In particular, callers of `mountDialog()` append the element, populate its supplied body/footer, and dispose it when their view unmounts; the wrapper owns native dialog behavior and connected-opener restoration.

Runtime strings are data: set text with DOM text APIs or route them through existing safe renderers. Never use a change as an excuse to embed mock stories, campaigns, user content, or unsafe HTML. Theme, reading width, artwork visibility, and last-visited navigation belong to browser display/navigation preferences. Display name and the existing automatic-choice, continuous-reading, and default turn-control settings remain on their server-profile API paths.

Create controls with the functions in `src/ui/controls.ts`. Do not add a plain `<button>`, `<input>`, `<select>` or `<textarea>`: `pnpm check:web:controls` counts the plain controls that are left in each file, and fails when a count grows. When you convert a file, lower its count or remove its entry in `scripts/check-web-next-controls.mjs`.

The same check refuses files of the Nexus interface (`apps/web` and `apps/shared-ui/profile`). Files in `apps/shared-ui/world` serve both interfaces and are allowed. `src/characters/` holds Web-Next's own copy of the Nexus character panels. Until Nexus is deleted, make a fix to one of these panels in both places.

## Build and catalogue workflow

Build the application with `pnpm build:web:next`. From the repository root, strictly check and build the separate browser fixture (Vite is installed in the replacement app package):

```powershell
pnpm exec tsc -p tsconfig.browser-fixtures.json --noEmit
Push-Location apps/web-next
try {
  pnpm exec vite build --config ../../tests/ui/vite.config.ts
  if ($LASTEXITCODE -ne 0) { throw "UI fixture build failed" }
} finally {
  Pop-Location
}
```

The Quiet Leaf and Web Awesome browser suites were removed on 2026-12-06 because no CI job ran them. The linkedom unit tests (`tests/unit/web-next-story-*.test.ts` and `tests/unit/web-next-composer.test.ts`) cover the reader and the composer. In a browser, `tests/e2e/web-next-reader.e2e.test.ts` covers the reader and `tests/e2e/web-next-controls.e2e.test.ts` the standard controls. The other removed files are in Git history at `1c17a47a`.

For interactive catalogue inspection, build the Core app and the fixture, run `pnpm exec tsx scripts/serve-ui-test-build.ts` in a dedicated terminal, and open [the catalogue](http://127.0.0.1:43175/ui-test/?catalogue=1). Add `&panel=automatic`, `comfortable`, `wide`, or `full` to inspect one panel. Do not rebuild bundles while the helper is running.

The catalogue uses fictional test-only content. It is not a live campaign, and it does not prove durable generation or provider parity. Record exact commands, candidate SHA, browser versions, and results in the acceptance record; these commands collect evidence, not release approval. The [Story smoke checklist](../workflows/story-interface-smoke-test.md) remains required before a release.

## Docker and release boundary

The image has one `/app/` build. To return to an earlier interface, deploy the previous tested image; no database or browser preference changes. Deploying any image remains a separate authorization.

## Core upgrades

Before proposing an upgrade, inspect the installed TypeScript declarations and the vendor release notes; recheck package and emitted icon license notices, icon-manifest confinement to the application origin, public CSS parts, and CSP. Then run the focused behavior tests, CSP browser suite, and relevant Story browser matrix. Review the lockfile and bundle delta explicitly. Never auto-merge an upgrade merely because unit tests pass, and never weaken CSP to make a result appear green.
