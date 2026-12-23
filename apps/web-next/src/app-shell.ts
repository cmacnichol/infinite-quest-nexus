import { initializeThemeControl, resolveThemeMediaQuery } from "./theme-control";
import type { ThemeController } from "./theme";
import type { DisplayPreferencesStore } from "./preferences/display-preferences";

export type AppNavigation = "home" | "world-library" | "world-editor" | "campaigns" | "story" | "data-transfer" | "setup" | "settings";

/** Static application-owned header content. Page data must never be interpolated here. */
export interface AppShellOptions {
  readonly storyHref?: string;
  /** A caller-owned store shared across a remount. The shell never disposes it. */
  readonly displayPreferences?: DisplayPreferencesStore;
}

const NAVIGATION_TITLES: Readonly<Record<AppNavigation, string>> = {
  home: "Home", "world-library": "World Library", "world-editor": "World Editor", campaigns: "Campaigns", story: "Story",
  "data-transfer": "Import and export", setup: "Setup", settings: "Settings"
};

function currentAttribute(current: AppNavigation, item: AppNavigation): string {
  // A world that is open for editing belongs to the library, and moving data to the settings.
  const place = current === "world-editor" ? "world-library" : current === "data-transfer" ? "settings" : current;
  return place === item ? ' aria-current="page"' : "";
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
          <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
          <span>Infinite Quest <b>Nexus</b></span>
        </a>
        <nav class="site-nav" aria-label="Primary navigation">
          <a href="/app/"${currentAttribute(currentNavigation, "home")}>Home</a>
          <a href="${storyHref}"${currentAttribute(currentNavigation, "story")}>Story</a>
          <a href="/app/campaigns"${currentAttribute(currentNavigation, "campaigns")}>Campaigns</a>
          <a href="/app/worlds"${currentAttribute(currentNavigation, "world-library")}>Worlds</a>
          <a href="/app/settings"${currentAttribute(currentNavigation, "settings")}>Settings</a>
        </nav>
        <a class="story-link" href="${storyHref}">
          Enter story
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg>
        </a>
        <span class="app-shell-campaign-menu" data-shell-campaign-menu hidden></span>
        <wa-button class="theme-toggle" appearance="plain" aria-label="Use dark theme" title="Use dark theme">
          <svg class="theme-icon theme-icon-sun" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3.5" />
            <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8" />
          </svg>
          <svg class="theme-icon theme-icon-moon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z" />
          </svg>
        </wa-button>
        <span class="app-shell-profile-menu" data-shell-profile-menu hidden></span>
      </header>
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
  const themeToggle = root.querySelector<HTMLElement>(".theme-toggle");
  if (!themeToggle || !view) throw new Error("The theme control could not be initialized.");

  const controller = initializeThemeControl(themeToggle, {
    root: document.documentElement,
    storage,
    mediaQuery: resolveThemeMediaQuery(view)
  });
  return controller;
}
