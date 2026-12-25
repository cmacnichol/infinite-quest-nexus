import type { ThemeController } from "../theme.js";
import { createCheckbox, createSelect, type CheckControl } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import type { DisplayPreferencesStore } from "./display-preferences.js";
import { mountProfileEditor, type ProfilePort } from "./profile-editor.js";
import { mountReadingFields } from "./reading-fields.js";
import type { ReadingSettings } from "./reading-settings.js";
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
  reading: ReadingSettings;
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
  browser.append(heading, theme);

  let artwork: CheckControl | null = null;
  if (options.campaignId !== null) {
    artwork = createCheckbox(document, "Show artwork in this campaign");
    artwork.dataset.preference = "campaign-artwork";
    browser.append(artwork);
  }

  const editor = mountProfileEditor(document, options.profile);
  const reading = document.createElement("section");
  reading.className = "preferences-reading";
  const readingHeading = document.createElement("h2");
  readingHeading.textContent = "Reading appearance";
  const readingFields = mountReadingFields(document, options.reading, { sample: true });
  reading.append(readingHeading, readingFields.element);
  dialog.body.append(browser, editor.element, reading);

  const unsubscribeTheme = options.theme.subscribe((current) => {
    theme.value = current;
  });
  const unsubscribeDisplay = options.display.subscribe((current) => {
    if (artwork && options.campaignId !== null) {
      artwork.checked = current.artworkByCampaign[options.campaignId] ?? true;
    }
  });

  theme.addEventListener("change", () => {
    const selected = theme.value;
    if (selected === "light" || selected === "dark") options.theme.set(selected);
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
      readingFields.dispose();
      dialog.dispose();
    }
  };
}
