import type { UserProfile } from "@infinite-quest/contracts";
import type { ProfilePort } from "./preferences/profile-editor";
import { initializeAppTheme, renderAppShell, type AppNavigation, type AppShellOptions } from "./app-shell";
import { createDisplayPreferences, DISPLAY_PREFERENCES_STORAGE_KEY, type DisplayPreferencesStore } from "./preferences/display-preferences";
import { createDeviceStorage } from "./preferences/device-storage";
import { createReadingSettings, type ReadingSettings } from "./preferences/reading-settings";
import { THEME_STORAGE_KEY, type ThemeController } from "./theme";
import { loadUserProfile, updateUserProfile } from "./user-profile-api";
import { mountShellMenus, type CampaignCommand } from "./app-shell-menus";
import { mountPreferencesDialog, type PreferencesDialog } from "./preferences/preferences-dialog";
import "./app-shell.css";

export interface MountedAppShell {
  readonly theme: ThemeController;
  readonly display: DisplayPreferencesStore;
  readonly reading: ReadingSettings;
  setCampaignCommands(items: readonly CampaignCommand[], onSelect: (id: string) => void): void;
  setStoryContext(campaignId: string | null): void;
  /** Tells the page about the user's profile once it is read, and again after each change. */
  onProfile(listener: (user: UserProfile) => void): () => void;
  dispose(): void;
}

function browserStorage(root: HTMLElement): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return root.ownerDocument.defaultView?.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Mounts the static shell and owns only resources it creates itself. */
export function mountAppShell(
  root: HTMLElement,
  pageMarkup: string,
  navigation: AppNavigation,
  options: AppShellOptions = {}
): MountedAppShell {
  renderAppShell(root, pageMarkup, navigation, options);
  const storage = createDeviceStorage(browserStorage(root));
  const identity = new AbortController();
  const theme = initializeAppTheme(root, storage);
  const borrowedDisplay = options.displayPreferences !== undefined;
  const display = options.displayPreferences ?? createDisplayPreferences(storage);
  if (borrowedDisplay) display.bindStorage?.(storage);
  let currentOwner: string | null = null;
  let currentProfile: UserProfile | null = null;
  const profileListeners = new Set<(user: UserProfile) => void>();
  /** Takes an answer only while the session still belongs to its user. */
  const checkUser = (user: UserProfile): void => {
    if (identity.signal.aborted) throw new DOMException("Profile session closed", "AbortError");
    if (currentOwner !== null && currentOwner !== user.id) {
      root.ownerDocument.defaultView?.dispatchEvent(new Event("app-identity-changed"));
      throw new DOMException("Profile session changed", "AbortError");
    }
    if (currentOwner !== user.id) {
      currentOwner = user.id;
      storage.activate(user);
      theme.reload?.();
      display.reload();
    }
  };
  const acceptProfile = async (request: () => Promise<UserProfile>): Promise<UserProfile> => {
    const acceptReading = reading.request();
    const user = await request();
    checkUser(user);
    currentProfile = user;
    acceptReading(user.settings.readerPreferences);
    for (const listener of [...profileListeners]) listener(user);
    return user;
  };
  const profile: ProfilePort = {
    load: signal => acceptProfile(() => loadUserProfile(signal)),
    save: (request, signal) => acceptProfile(() => updateUserProfile(request, signal))
  };
  let otherUser = false;
  const reading = createReadingSettings({
    display,
    load: () => profile.load(identity.signal),
    // The last change is still sent when the page is left, so the request has no signal. It must not reach the profile of someone else.
    save: async (readerPreferences) => {
      if (otherUser) throw new DOMException("Profile session changed", "AbortError");
      // The profile dialog saves the other settings by itself, so they can be older in this answer.
      checkUser(await updateUserProfile({ settings: { readerPreferences } }));
    }
  });
  let preferences: PreferencesDialog | null = null;
  let preferenceCampaignId: string | null = null;
  const openPreferences = (): void => {
    if (disposed) return;
    if (!preferences) {
      preferences = mountPreferencesDialog(root, {
        theme,
        display,
        reading,
        profile,
        campaignId: preferenceCampaignId
      });
    }
    void preferences.open();
  };
  const menus = mountShellMenus(root, openPreferences);
  const view = root.ownerDocument.defaultView;
  let disposed = false;
  let storyCampaignId: string | null = null;

  reading.load();
  const onIdentityChange = () => {
    otherUser = true;
    identity.abort();
    storage.activate(null);
    theme.reload?.();
    display.reload();
    preferences?.dispose();
    preferences = null;
    menus.dispose();
    if (navigation !== "settings") {
      root.replaceChildren();
      view?.location?.reload();
    }
  };
  view?.addEventListener("app-identity-changed", onIdentityChange);
  const onStorage = (event: StorageEvent): void => {
    if (disposed || !event.key) return;
    if (event.key === storage.key(DISPLAY_PREFERENCES_STORAGE_KEY)) display.reload();
    if (event.key === storage.key(THEME_STORAGE_KEY)) theme.reload?.();
  };
  view?.addEventListener("storage", onStorage);
  view?.addEventListener("pagehide", reading.flush);

  return {
    theme,
    display,
    reading,
    setCampaignCommands(items, onSelect): void {
      if (disposed) return;
      menus.setCampaignCommands(items, onSelect);
    },
    setStoryContext(campaignId): void {
      if (disposed || storyCampaignId === campaignId) return;
      storyCampaignId = campaignId;
      root.dataset.storyCampaignId = campaignId ?? "";
      const preferenceContextChanged = preferenceCampaignId !== campaignId;
      preferenceCampaignId = campaignId;
      menus.setStoryContext(campaignId);
      if (preferences && preferenceContextChanged) {
        preferences.close();
        preferences.dispose();
        preferences = null;
        preferenceCampaignId = campaignId;
      }
    },
    onProfile(listener): () => void {
      profileListeners.add(listener);
      if (currentProfile) listener(currentProfile);
      return () => profileListeners.delete(listener);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      profileListeners.clear();
      reading.dispose();
      identity.abort();
      view?.removeEventListener("app-identity-changed", onIdentityChange);
      view?.removeEventListener("storage", onStorage);
      view?.removeEventListener("pagehide", reading.flush);
      preferences?.dispose();
      menus.dispose();
      theme.dispose();
      if (!borrowedDisplay) display.dispose();
    }
  };
}
