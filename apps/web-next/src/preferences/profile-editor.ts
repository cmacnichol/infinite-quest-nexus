import { PLAY_MODE_DEFAULT_FIELD_LABEL, playModeOptions } from "@infinite-quest/client-core";
import {
  userProfileUpdateSchema,
  type UserProfile,
  type UserProfileUpdate
} from "@infinite-quest/contracts";
import { createButton, createCheckbox, createField, createSelect } from "../ui/controls.js";
import { mountReaderPreferenceFields } from "./reader-preference-fields.js";

export interface ProfilePort {
  load(signal?: AbortSignal): Promise<UserProfile>;
  save(update: UserProfileUpdate, signal?: AbortSignal): Promise<UserProfile>;
}

export interface ProfileEditor {
  readonly element: HTMLElement;
  load(): Promise<void>;
  dispose(): void;
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function mountProfileEditor(document: Document, port: ProfilePort): ProfileEditor {
  const element = document.createElement("section");
  element.className = "preferences-profile";
  element.setAttribute("aria-label", "Profile preferences");

  const heading = document.createElement("h2");
  heading.textContent = "Profile";
  const fields = document.createElement("fieldset");
  fields.disabled = true;
  fields.dataset.profileFields = "";

  const displayName = createField(document, "Display name", { type: "text", maxLength: 120 });
  displayName.setAttribute("autocomplete", "name");
  displayName.dataset.profile = "display-name";

  const autoSubmit = createCheckbox(document, "Submit turn choices automatically");
  autoSubmit.dataset.profile = "auto-submit";

  const continuousReading = createCheckbox(document, "Continue reading through accepted turns");
  continuousReading.dataset.profile = "continuous-reading";
  const appliesOnNextLoad = document.createElement("p");
  appliesOnNextLoad.dataset.profileLoadNote = "";
  appliesOnNextLoad.textContent = "Applies when Story next loads.";

  const turnStyle = createSelect(document, PLAY_MODE_DEFAULT_FIELD_LABEL,
    playModeOptions({ current: null, activeTurnNumber: 0, includeActionOnly: true }).map(({ value, label }) => ({ value, label })), "");
  turnStyle.dataset.profile = "turn-control-style";
  const reader = mountReaderPreferenceFields(document);
  fields.append(displayName, autoSubmit, continuousReading, appliesOnNextLoad, turnStyle, reader.element);

  const status = document.createElement("p");
  status.dataset.profileStatus = "";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const retry = createButton(document, "Retry");
  retry.hidden = true;
  retry.dataset.profileRetry = "";
  element.append(heading, fields, status, retry);

  const controller = new AbortController();
  let disposed = false;
  let loaded = false;
  let editRevision = 0;
  let unsavedRevision: number | null = null;
  let loadRevision = 0;
  let saveQueue: Promise<void> = Promise.resolve();
  let failedSave: { update: UserProfileUpdate; revision: number } | null = null;

  const setFieldsDisabled = (disabled: boolean): void => {
    fields.disabled = disabled;
    for (const control of [displayName, autoSubmit, continuousReading, turnStyle]) control.disabled = disabled;
    reader.setDisabled(disabled);
  };

  const setStatus = (next: string, state: "idle" | "saving" | "error", canRetry = false): void => {
    if (disposed) return;
    status.textContent = next;
    status.dataset.state = state;
    retry.hidden = !canRetry;
  };

  const applyProfile = (profile: UserProfile): void => {
    reader.set(profile.settings.readerPreferences);
    displayName.value = profile.displayName;
    autoSubmit.checked = profile.settings.autoSubmitTurnChoices;
    continuousReading.checked = profile.settings.continuousReading;
    turnStyle.value = profile.settings.defaultTurnControlStyle;
  };

  const applySavedSettings = (profile: UserProfile): void => {
    autoSubmit.checked = profile.settings.autoSubmitTurnChoices;
    continuousReading.checked = profile.settings.continuousReading;
    turnStyle.value = profile.settings.defaultTurnControlStyle;
  };

  const captureUpdate = (): UserProfileUpdate | null => {
    const parsed = userProfileUpdateSchema.safeParse({
      displayName: displayName.value.trim(),
      settings: {
        autoSubmitTurnChoices: autoSubmit.checked,
        continuousReading: continuousReading.checked,
        defaultTurnControlStyle: turnStyle.value,
        readerPreferences: reader.get()
      }
    });
    if (!parsed.success) {
      displayName.setAttribute("aria-invalid", "true");
      setStatus(parsed.error.issues[0]?.message ?? "Profile settings are invalid.", "error");
      return null;
    }
    displayName.removeAttribute("aria-invalid");
    return parsed.data;
  };

  const queueSave = (update: UserProfileUpdate, requestRevision: number): void => {
    saveQueue = saveQueue.catch(() => undefined).then(async () => {
      if (disposed) return;
      if (requestRevision === editRevision) setStatus("Saving profile…", "saving");
      try {
        const saved = await port.save(update, controller.signal);
        if (!disposed && requestRevision === editRevision) {
          if (unsavedRevision === requestRevision) unsavedRevision = null;
          applySavedSettings(saved);
          failedSave = null;
          setStatus("Profile saved.", "idle");
        }
      } catch (error) {
        if (!disposed && requestRevision === editRevision) {
          failedSave = { update, revision: requestRevision };
          setStatus(message(error, "Profile settings could not be saved. Try again."), "error", true);
        }
      }
    });
  };

  const saveCurrent = (): void => {
    if (disposed || !loaded) return;
    const requestRevision = ++editRevision;
    unsavedRevision = requestRevision;
    failedSave = null;
    const update = captureUpdate();
    if (update) queueSave(update, requestRevision);
  };

  const load = async (): Promise<void> => {
    if (disposed) return;
    if (unsavedRevision !== null) return;
    const requestRevision = ++loadRevision;
    const requestEditRevision = editRevision;
    loaded = false;
    setFieldsDisabled(true);
    setStatus("Loading profile…", "saving");
    try {
      const profile = await port.load(controller.signal);
      if (disposed || requestRevision !== loadRevision) return;
      if (unsavedRevision !== null || requestEditRevision !== editRevision) {
        setFieldsDisabled(false);
        return;
      }
      applyProfile(profile);
      loaded = true;
      setFieldsDisabled(false);
      setStatus("", "idle");
    } catch (error) {
      if (disposed || requestRevision !== loadRevision) return;
      if (unsavedRevision !== null || requestEditRevision !== editRevision) {
        setFieldsDisabled(false);
        return;
      }
      setFieldsDisabled(true);
      setStatus(message(error, "Profile settings could not be loaded. Try again."), "error", true);
    }
  };

  displayName.addEventListener("input", saveCurrent);
  autoSubmit.addEventListener("change", saveCurrent);
  continuousReading.addEventListener("change", saveCurrent);
  turnStyle.addEventListener("change", saveCurrent);
  reader.element.addEventListener("change", saveCurrent);
  retry.addEventListener("click", () => {
    if (failedSave && failedSave.revision === editRevision) {
      queueSave(failedSave.update, failedSave.revision);
      return;
    }
    void load();
  });

  return {
    element,
    load,
    dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      failedSave = null;
      displayName.value = "";
      ++editRevision;
      ++loadRevision;
      setFieldsDisabled(true);
      retry.hidden = true;
    }
  };
}
