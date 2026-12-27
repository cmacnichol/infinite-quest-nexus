# Web Awesome Core preserves the application boundary

## Status

Accepted. Web Awesome supplies the controls of the whole `/app/` interface. It began as an option for the Story page. The native renderer and the build option that this record once kept as a way back are gone.

The redesign in [issue 559](https://github.com/cmacnichol/infinite-quest-nexus/issues/559) keeps Web Awesome for its prototypes. A change after that needs a new decision.

## Context

The interface needs accessible controls without moving the Vite application to a framework, and without making vendor styling, assets or overlay behavior authoritative. The dialog of Core 3.12.0, the first version used, did not provide the required accessible name in Chromium, so overlays belong to the application.

## Decision

Pin `@awesome.me/webawesome` to an exact version and load only the control modules in use. The tokens in `apps/web-next/src/theme/tokens.css` are authoritative; `apps/web-next/src/ui/web-awesome-theme.css` is the one adapter that maps them to Core tokens, and it uses documented public CSS parts only. System icons are built with the application and served from the same origin. There is no runtime CDN, hosted theme, external font, autoloader, whole-library import, or Pro dependency.

Use the application's own `mountDialog()` for overlays. It supplies a labelled native dialog, close and Escape behavior, return of the focus to the opening control, and explicit disposal, without patching Core or adding another focus trap. Control modules expose typed callbacks, and each view cleans up what it creates.

This decision does not relax the CSP or change campaign and profile APIs, ownership boundaries, accepted turns, generation idempotency, or independent illustration jobs. Display and navigation preferences of the browser remain local.

## Consequences

- Core additions are individual imports, typed at the application boundary, and mapped through the shared adapter instead of page-local overrides.
- A Core upgrade needs a review of the installed types, release notes and license notices, same-origin icons, focused and browser tests, and a bundle comparison. Unit tests alone are not enough. See [Web Awesome maintenance](../ui/web-awesome-maintenance.md).
- The way back to an earlier interface is the previous tested image.
