import { PLAY_MODE_DEFAULT_FIELD_LABEL, playModeOptions } from "@infinite-quest/client-core";
import { initializeThemeControl, resolveThemeMediaQuery } from "./theme-control";
import type { ThemeController } from "./theme";
import type { DisplayPreferencesStore } from "./preferences/display-preferences";
import type { UiImplementation } from "./ui/feature-policy";

export type AppNavigation = "world-library" | "world-editor" | "campaigns" | "story" | "data-transfer" | "setup" | "settings";

/** Static application-owned header content. Page data must never be interpolated here. */
export interface AppShellOptions {
  readonly headerToolsMarkup?: string;
  readonly storyHref?: string;
  readonly uiImplementation?: UiImplementation;
  /** A caller-owned store shared across a remount. The shell never disposes it. */
  readonly displayPreferences?: DisplayPreferencesStore;
}

const NAVIGATION_TITLES: Readonly<Record<AppNavigation, string>> = {
  "world-library": "World Library", "world-editor": "World Editor", campaigns: "Campaigns", story: "Story",
  "data-transfer": "Data Transfer", setup: "Setup", settings: "Settings"
};

function currentAttribute(current: AppNavigation, item: AppNavigation): string {
  return current === item ? ' aria-current="page"' : "";
}

export function renderAppShell(
  root: HTMLElement,
  pageMarkup: string,
  currentNavigation: AppNavigation,
  options: AppShellOptions = {}
): void {
  const storyHref = options.storyHref ?? "/app/story";
  // index.html ships one static title; every page mounts through here, so name the tab per section.
  root.ownerDocument.title = `${NAVIGATION_TITLES[currentNavigation]} · Infinite Quest Nexus`;
  root.innerHTML = `
    <div class="app-shell">
      <header class="site-header">
        <a class="brand" href="/app/" aria-label="Infinite Quest Nexus home">
          <span class="visually-hidden">World Library — </span>
          <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
          <span>Infinite Quest <b>Nexus</b></span>
        </a>
        <nav class="site-nav" aria-label="Primary navigation">
          <a href="/app/worlds"${currentAttribute(currentNavigation, "world-library")}>World Library</a>
          <a href="/app/campaigns"${currentAttribute(currentNavigation, "campaigns")}>Campaigns</a>
          <a href="${storyHref}"${currentAttribute(currentNavigation, "story")}>Story</a>
          <a href="/app/data-transfer"${currentAttribute(currentNavigation, "data-transfer")}>Data Transfer</a>
          <a data-settings-link href="/app/settings"${currentAttribute(currentNavigation, "settings")}>Settings</a>
        </nav>
        <a class="story-link" href="${storyHref}">
          Enter story
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg>
        </a>
        ${options.headerToolsMarkup ?? ""}
        <span class="app-shell-campaign-menu" data-shell-campaign-menu hidden></span>
        <button class="theme-toggle" type="button" aria-label="Use dark theme" title="Use dark theme">
          <svg class="theme-icon theme-icon-sun" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3.5" />
            <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8" />
          </svg>
          <svg class="theme-icon theme-icon-moon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z" />
          </svg>
        </button>
        <button class="user-profile-toggle" type="button" aria-label="User profile and settings" title="User profile and settings">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 8a7 7 0 0 1 14 0" /></svg>
        </button>
        <span class="app-shell-profile-menu" data-shell-profile-menu hidden></span>
      </header>
      <dialog class="user-profile-dialog" aria-labelledby="user-profile-title">
        <form method="dialog">
          <header>
            <div>
              <h2 id="user-profile-title">User profile</h2>
              <p>Changes save automatically.</p>
            </div>
            <button type="button" data-user-profile-close aria-label="Close user profile settings">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </button>
          </header>
          <fieldset data-user-profile-fields>
            <label class="user-profile-field">Display name<input id="user-profile-display-name" type="text" autocomplete="name" maxlength="120" required /></label>
            <label class="user-profile-check"><input id="user-profile-auto-submit" type="checkbox" />Automatically submit selected story choices</label>
            <label class="user-profile-check"><input id="user-profile-continuous-reading" type="checkbox" />Keep the full story in view while reading</label>
            <label class="user-profile-field">${PLAY_MODE_DEFAULT_FIELD_LABEL}
              <select id="user-profile-turn-style">
                ${playModeOptions({ current: null, activeTurnNumber: 0, includeActionOnly: true }).map((mode) => `<option value="${mode.value}">${mode.label}</option>`).join("")}
              </select>
            </label>
          </fieldset>
          <p class="user-profile-status" data-user-profile-status role="status" aria-live="polite"></p>
        </form>
      </dialog>
      ${pageMarkup}
      <footer>
        <p>Infinite Quest Nexus</p>
        <p>Worlds remain separate from the campaigns they inspire.</p>
      </footer>
    </div>
  `;
}

export function initializeAppTheme(root: HTMLElement, storage: Pick<Storage, "getItem" | "setItem"> | null = null): ThemeController {
  const document = root.ownerDocument;
  const view = document.defaultView;
  const themeToggle = root.querySelector<HTMLButtonElement>(".theme-toggle");
  if (!themeToggle || !view) throw new Error("The theme control could not be initialized.");

  const controller = initializeThemeControl(themeToggle, {
    root: document.documentElement,
    storage,
    mediaQuery: resolveThemeMediaQuery(view)
  });
  return controller;
}
