import { movedSettingsPath, parseSettingsRoute } from "./settings/sections";
import "./styles.css";
import "./characters/characters.css";
import { generateWorldPreview } from "./world-creation-api";
import { createAuthoringJobsApi } from "./authoring-jobs-api";
import { mountCampaignEditorPage } from "./campaign-editor-page";
import { campaignRouteFromPath } from "./campaign-editor-model";
import { mountCharacterWorkspacePage } from "./character-workspace-page";
import { characterSessionKeyFromPath } from "./character-workspace-session";
import { isWorldCreationPath } from "./world-creation-model";
import { mountWorldCreationPage } from "./world-creation-page";
import { worldIdFromPath } from "./world-editor-model";
import { mountWorldEditorPage } from "./world-editor-page";
import { mountWorldLibraryPage, type MountedPage } from "./world-library-page";
import { mountStoryPlayerPage } from "./story-player-page";
import { storyRouteFromLocation } from "./story-route";
import { mountHomePage } from "./home/home-page";
import { oldLibraryTarget } from "./navigation/old-address";
import { isAppEntryPath } from "./navigation/story-resume";
import { mountDataTransferPage } from "./data-transfer-page";
import { provideRandomIds } from "./random-ids";
import { ensureWebAwesome } from "./ui/web-awesome";

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("The replacement app root is missing.");
const appRoot: HTMLElement = root;

let mountedPage: MountedPage | null = null;
let pageDisposed = false;

async function start(): Promise<MountedPage | null> {
  provideRandomIds();
  await ensureWebAwesome();
  if (pageDisposed) return null;
  const address = new URL(window.location.href);
  if (isAppEntryPath(address.pathname)) {
    const target = oldLibraryTarget(address.hash);
    if (target === null) return mountHomePage(appRoot);
    window.location.replace(target);
    return null;
  }
  const moved = movedSettingsPath(address);
  if (moved) {
    window.location.replace(moved);
    return null;
  }
  const settingsRoute = parseSettingsRoute(address);
  if (settingsRoute) {
    const { mountSettingsPage } = await import("./settings/page");
    return pageDisposed ? null : mountSettingsPage(appRoot, settingsRoute);
  }
  const characterSessionKey = characterSessionKeyFromPath(window.location.pathname);
  const storyRoute = storyRouteFromLocation(window.location.pathname, window.location.search);
  const campaignRoute = campaignRouteFromPath(window.location.pathname);
  const worldId = worldIdFromPath(window.location.pathname);
  return characterSessionKey !== null
    ? mountCharacterWorkspacePage(appRoot, characterSessionKey, { authoringJobsApi: createAuthoringJobsApi() })
    : storyRoute !== null
      ? mountStoryPlayerPage(appRoot, storyRoute)
      : campaignRoute !== null
        ? mountCampaignEditorPage(appRoot, campaignRoute)
        : window.location.pathname === "/app/data-transfer" || window.location.pathname === "/app/data-transfer/"
          ? mountDataTransferPage(appRoot)
          : isWorldCreationPath(window.location.pathname)
            ? mountWorldCreationPage(appRoot, { generateWorldPreview, authoringJobsApi: createAuthoringJobsApi() })
            : window.location.pathname === "/app/worlds" || window.location.pathname === "/app/worlds/"
              ? mountWorldLibraryPage(appRoot)
              : worldId === null
              ? mountWorldLibraryPage(appRoot)
              : mountWorldEditorPage(appRoot, worldId, { authoringJobsApi: createAuthoringJobsApi() });
}

function showLoading(): void {
  appRoot.replaceChildren();
  const loading = document.createElement("main");
  loading.id = "main-content";
  loading.setAttribute("aria-busy", "true");
  loading.setAttribute("aria-live", "polite");
  loading.textContent = "Loading application interface…";
  appRoot.append(loading);
}

function showStartFailure(error: unknown): void {
  appRoot.replaceChildren();
  const main = document.createElement("main");
  main.id = "main-content";
  const heading = document.createElement("h1");
  heading.textContent = "Application interface unavailable";
  const message = document.createElement("p");
  message.setAttribute("role", "alert");
  message.textContent = error instanceof Error && error.message ? error.message : "The interface could not be loaded. Try again.";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry";
  retry.addEventListener("click", () => { void boot(); }, { once: true });
  main.append(heading, message, retry);
  appRoot.append(main);
}

async function boot(): Promise<void> {
  if (pageDisposed || mountedPage) return;
  showLoading();
  try {
    const page = await start();
    if (page === null || pageDisposed) {
      page?.dispose();
      return;
    }
    mountedPage = page;
  } catch (error) {
    if (!pageDisposed) showStartFailure(error);
  }
}

function onPageHide(event: PageTransitionEvent): void {
  if (event.persisted) return;
  window.removeEventListener("pagehide", onPageHide);
  pageDisposed = true;
  mountedPage?.dispose();
  mountedPage = null;
}

window.addEventListener("pagehide", onPageHide);
void boot();
