import { beforeEach, vi } from "vitest";

/**
 * Runs the tests of the Nexus character panels against Web-Next's copies of them, with plain HTML in place of Web Awesome.
 * Until Nexus is deleted, a fix in one place that is missing in the other fails here or in the panel's own test file.
 */
vi.mock("../../apps/web-next/src/ui/controls.js", async (original) => ({ ...await original<object>(), ...await import("../helpers/native-controls.js") }));
vi.mock("../../apps/web-next/src/ui/menu.js", () => import("../helpers/native-controls.js"));
vi.mock("../../apps/web/src/campaign-cast-panel.js", async () => {
  const copy = await import("../../apps/web-next/src/characters/campaign-cast-panel.js");
  return { ...copy, createLegacyCastPanel: copy.createCastPanel };
});
vi.mock("../../apps/web/src/campaign-cast-scan-panel.js", () => import("../../apps/web-next/src/characters/campaign-cast-scan-panel.js"));
vi.mock("../../apps/web/src/cast-review-queue.js", () => import("../../apps/web-next/src/characters/cast-review-queue.js"));
vi.mock("../../apps/web/src/character-review-source.js", () => import("../../apps/web-next/src/characters/character-review-source.js"));
vi.mock("../../apps/web/src/point-of-view-selector.js", () => import("../../apps/web-next/src/characters/point-of-view-selector.js"));
vi.mock("../../apps/web/src/character-editor/cast-roster-view.js", async () => {
  const copy = await import("../../apps/web-next/src/characters/cast-roster-view.js"), context = { playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, startingCharacterCastWrites: true };
  return { renderCastRoster: (host: HTMLElement, options: object) => copy.renderCastRoster(host, { cards: { context }, ...options } as never) };
});
vi.mock("../../apps/web/src/character-editor/character-page-view.js", () => import("../../apps/web-next/src/characters/character-page-view.js"));
vi.mock("../../apps/web/src/character-editor/character-settings-view.js", () => import("../../apps/web-next/src/characters/character-settings-view.js"));
vi.mock("../../apps/web/src/character-editor/flesh-out-panel.js", () => import("../../apps/web-next/src/characters/flesh-out-panel.js"));
vi.mock("../../apps/web/src/character-editor/match-feed-view.js", () => import("../../apps/web-next/src/characters/match-feed-view.js"));
vi.mock("../../apps/web/src/character-editor/observation-review.js", () => import("../../apps/web-next/src/characters/observation-review.js"));
vi.mock("../../apps/web/src/character-editor/photo-control.js", () => import("../../apps/web-next/src/characters/photo-control.js"));
vi.mock("../../apps/web/src/character-editor/profile-organize.js", () => import("../../apps/web-next/src/characters/profile-organize.js"));
vi.mock("../../apps/web/src/character-editor/review-create-form.js", () => import("../../apps/web-next/src/characters/review-create-form.js"));
vi.mock("../../apps/web/src/character-editor/review-groups-view.js", () => import("../../apps/web-next/src/characters/review-groups-view.js"));
vi.mock("../../apps/web/src/character-editor/scene-characters.js", () => import("../../apps/web-next/src/characters/scene-characters.js"));
vi.mock("../../apps/web/src/character-editor/section-refine.js", () => import("../../apps/web-next/src/characters/section-refine.js"));

/** What Web-Next does differently on purpose. Its own tests cover each: `web-next-campaign-characters`, `web-next-menu` and the Story page tests. */
const DIFFERENT: Readonly<Record<string, string>> = {
  "Nexus reads the lock when a page opens and does not poll (cast editing true)": "Web-Next follows the lock while a page is open.",
  "Nexus reads the lock when a page opens and does not poll (cast editing false)": "Web-Next follows the lock while a page is open.",
  "a lock change under an open menu leaves the focus at the menu, and Escape closes only the menu": "More actions is the standard menu.",
  "More actions: Escape closes only the menu and returns to the button, arrows move between items, an outside press closes it": "More actions is the standard menu.",
  "renders status, actions, rows safely and main first": "The list shows cards instead of rows.",
  "debounces search, submits and filters immediately, and cancels on disposal": "The filters are buttons instead of a list.",
  "comes after the tracking level, lists the default and the story provider first and shows the saved one": "The matching options are one standard control.",
  "shows the tracking select, the matching options and the rules": "Each matching option holds its own explanation.",
  "labels the list, names each option and describes the selected one": "The standard list has its own name and hint.",
  "shows a notice in the live region and links a thin character": "The standard list has its own name and hint."
};
beforeEach(({ task, skip }) => { if (DIFFERENT[task.name]) skip(DIFFERENT[task.name]); });

await import("./campaign-cast-panel.test.js");
await import("./campaign-cast-scan-recovery.test.js");
await import("./cast-review-queue.test.js");
await import("./cast-roster-view.test.js");
await import("./character-page-view.test.js");
await import("./character-photo-control.test.js");
await import("./character-review-decisions.test.js");
await import("./character-review-source.test.js");
await import("./character-section-refine-panel.test.js");
await import("./character-settings-view.test.js");
await import("./flesh-out-panel.test.js");
await import("./match-feed-view.test.js");
await import("./observation-review.test.js");
await import("./profile-organize.test.js");
await import("./review-groups-view.test.js");
await import("./scene-characters.test.js");
await import("./story-point-of-view-selector.test.js");
