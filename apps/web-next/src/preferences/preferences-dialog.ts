import type { ThemeController } from "../theme.js";
import { createCheckbox, createSelect, type CheckControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import type { DisplayPreferencesStore, StoryWidth } from "./display-preferences.js";
import { mountProfileEditor, type ProfilePort } from "./profile-editor.js";
import "./preferences.css";

export interface PreferencesDialog {
  open(): Promise<void>;
  close(): void;
  dispose(): void;
}

function currentOpener(document: Document): HTMLElement | null {
  const candidate = document.activeElement;
  return candidate !== null && candidate !== undefined && candidate.nodeType === 1 && typeof (candidate as HTMLElement).focus === "function"
    ? candidate as HTMLElement
    : null;
}

export function mountPreferencesDialog(root: HTMLElement, options: Readonly<{
  theme: ThemeController;
  display: DisplayPreferencesStore;
  profile: ProfilePort;
  campaignId: string | null;
}>): PreferencesDialog {
  const document = root.ownerDocument;
  const dialog = mountDialog(document, { label: "User Profile" });
  dialog.element.classList.add("device-profile-dialog");
  root.append(dialog.element);

  const browser = document.createElement("section");
  browser.className = "preferences-browser";
  const heading = document.createElement("h2");
  heading.textContent = "On this device";

  const theme = createSelect(document, "Theme", [{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }], options.theme.current());
  theme.dataset.preference = "theme";
  const width = createSelect(document, "Story width", [
    { value: "auto", label: "Use my reading settings" },
    { value: "comfortable", label: "Comfortable" },
    { value: "wide", label: "Wide" },
    { value: "full", label: "Full width" }
  ], options.display.get().storyWidth);
  width.dataset.preference = "story-width";
  browser.append(heading, theme, width);

  let artwork: CheckControl | null = null;
  if (options.campaignId !== null) {
    artwork = createCheckbox(document, "Show artwork in this campaign");
    artwork.dataset.preference = "campaign-artwork";
    browser.append(artwork);
  }

  const editor = mountProfileEditor(document, options.profile);
  dialog.body.append(browser, editor.element);

  const unsubscribeTheme = options.theme.subscribe((current) => {
    theme.value = current;
  });
  const unsubscribeDisplay = options.display.subscribe((current) => {
    width.value = current.storyWidth;
    if (artwork && options.campaignId !== null) {
      artwork.checked = current.artworkByCampaign[options.campaignId] ?? true;
    }
  });

  theme.addEventListener("change", () => {
    const selected = theme.value;
    if (selected === "light" || selected === "dark") options.theme.set(selected);
  });
  width.addEventListener("change", () => {
    const selected = width.value;
    if (selected === "auto" || selected === "comfortable" || selected === "wide" || selected === "full") {
      options.display.setStoryWidth(selected as StoryWidth);
    }
  });
  artwork?.addEventListener("change", () => {
    if (options.campaignId !== null && artwork) options.display.setCampaignArtwork(options.campaignId, artwork.checked);
  });

  let disposed = false;
  return {
    async open(): Promise<void> {
      if (disposed) return;
      dialog.open(currentOpener(document));
      await editor.load();
    },
    close(): void {
      if (disposed) return;
      dialog.close();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeTheme();
      unsubscribeDisplay();
      editor.dispose();
      dialog.dispose();
    }
  };
}
