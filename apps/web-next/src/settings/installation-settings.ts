import { createSettingsSession, settingsValue, type InstanceSettingsApi, type SettingsState } from "@infinite-quest/client-core";
import type { MetaResponse, SettingsFieldDescriptor } from "@infinite-quest/contracts";
import { block } from "../ui/blocks.js";
import { createButton, createCheckbox, createField, createSelect, focusWhenReady, type ButtonControl, type FieldControl } from "../ui/controls.js";
import { displayUnit, fromDisplayUnit, readableValue } from "./instance-editor.js";
import { fieldHelp, fieldLabel } from "./installation-fields.js";
import { createRestart } from "./restart.js";
import type { InstallationSection } from "./sections.js";

const MISSING_REASON = "Enter a reason before saving.";
type Loaded = SettingsState & { readonly view: NonNullable<SettingsState["view"]>; readonly draft: NonNullable<SettingsState["draft"]> };

export interface InstallationSettingsOptions {
  readonly section: InstallationSection;
  readonly api: InstanceSettingsApi;
  /** Which version runs. Only Diagnostics shows it. */
  meta(): Promise<MetaResponse>;
}

/** One section of the settings of the installation. A saved change waits for a restart. */
export function mountInstallationSettings(root: HTMLElement, { section, api, meta }: InstallationSettingsOptions): { dispose(): void } {
  const document = root.ownerDocument, view = document.defaultView!, session = createSettingsSession(api);
  let disposed = false, version: MetaResponse | null = null;
  let review = false, resetPreview = false, problems: string[] = [], reason = "";
  /** The live control stays where it is while its own change goes through, so that the keyboard focus is never lost. */
  let editing = false;
  /** A number that is typed but not yet taken over. */
  let typing = false;

  const text = <K extends keyof HTMLElementTagNameMap>(tag: K, content = "", className = "") => {
    const element = document.createElement(tag);
    if (content) element.textContent = content;
    if (className) element.className = className;
    return element;
  };
  const announce = (content: string, role = "status") => { const line = text("p", content, "settings-status"); line.setAttribute("role", role); return line; };
  const loaded = (state: SettingsState): state is Loaded => Boolean(state.view && state.draft);
  const savedValue = ({ view }: Loaded, field: SettingsFieldDescriptor) => settingsValue(view.requested ?? view.active, field.key);
  const isChanged = (state: Loaded, field: SettingsFieldDescriptor) => settingsValue(state.draft, field.key) !== savedValue(state, field);
  const drafts = (state: SettingsState) => typing || (loaded(state) && state.view.fields.some((field) => isChanged(state, field)));

  const restart = createRestart(view, api, { changed: () => { if (!disposed && !typing) render(); }, reload: () => session.load() });
  const canRestart = (state: SettingsState) => loaded(state) && !restart.busy && !state.busy && !state.conflict && !drafts(state)
    && state.view.requestedRevision !== null && state.view.activationStatus === "restart_required";

  const forget = () => { reason = ""; problems = []; review = false; resetPreview = false; typing = false; };
  const settled = () => { problems = []; review = false; resetPreview = false; };

  function unlockForm(): HTMLFormElement {
    const form = text("form", "", "settings-unlock"), key = createField(document, "Operator management key", { type: "password", required: true, maxLength: 4096, hint: "The key stays only in this form until it is sent. The access ends after 15 minutes." });
    key.setAttribute("autocomplete", "off");
    key.dataset.focus = "unlock-key";
    form.append(key, createButton(document, "Unlock installation settings", { kind: "primary", submit: true }));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = key.value;
      if (!value) return;
      key.value = "";
      void session.unlock(value);
    });
    return form;
  }

  function fieldRow(state: Loaded, field: SettingsFieldDescriptor, update: () => void): HTMLElement {
    const id = `setting-${field.key.replaceAll(".", "-")}`, row = text("div", "", "settings-field"), value = settingsValue(state.draft, field.key), label = fieldLabel(field), help = fieldHelp(field), unit = displayUnit(field);
    const disabled = state.busy || restart.busy || state.view.requestedRevision === null || field.lockReason === "deployment_disabled";
    const accept = (read: () => boolean | number | string) => {
      typing = false;
      try {
        const next = read();
        if (typeof next === "number" && field.permittedRange && (next < field.permittedRange.min || next > field.permittedRange.max)) throw new Error("Outside the permitted range.");
        settled();
        editing = true;
        try { session.edit(field.key, next); } finally { editing = false; }
        root.querySelectorAll(".settings-validation, .settings-review, .settings-status").forEach((element) => element.remove());
        update();
      } catch (error) {
        problems = [`${label}: ${error instanceof Error ? error.message : "Invalid value."}`];
        render(".settings-validation");
      }
    };
    let control: HTMLElement;
    if (field.kind === "boolean") {
      const box = createCheckbox(document, label, value === true, help);
      box.disabled = disabled;
      box.addEventListener("change", () => accept(() => box.checked));
      control = box;
    } else if (field.kind === "enum") {
      const select = createSelect(document, label, ["fatal", "error", "warn", "info", "debug", "trace", "silent"].map((level) => ({ value: level, label: level })), String(value), help);
      select.disabled = disabled;
      select.addEventListener("change", () => accept(() => select.value!));
      control = select;
    } else {
      const shown = readableValue(field, value).split(" ")[0]!, input: FieldControl = createField(document, label, { value: shown, hint: help, disabled });
      input.setAttribute("inputmode", "decimal");
      if (unit.label) { const suffix = text("span", unit.label); suffix.setAttribute("slot", "end"); input.append(suffix); }
      input.addEventListener("input", () => { typing = input.value !== shown; update(); });
      input.addEventListener("change", () => accept(() => fromDisplayUnit(input.value, unit.factor)));
      control = input;
    }
    control.id = id;
    control.dataset.focus = id;
    row.append(control);
    const active = settingsValue(state.view.active, field.key), saved = savedValue(state, field);
    if (active !== saved) row.append(text("p", `Active: ${readableValue(field, active)} · Saved: ${readableValue(field, saved)}`, "settings-comparison"));
    return row;
  }

  const comparison = (title: string, copy: string, rows: readonly string[], ...more: Node[]) => {
    const part = text("section", "", "settings-review"), list = text("ul");
    part.tabIndex = -1;
    list.append(...rows.map((row) => text("li", row)));
    part.append(text("h3", title), ...(copy ? [text("p", copy)] : []), list, ...more);
    return part;
  };

  function editor(state: Loaded): Node[] {
    const fields = state.view.fields.filter((field) => field.section === section), keys = fields.map((field) => field.key), blocked = state.busy || restart.busy;
    let save: ButtonControl, apply: ButtonControl | null = null;
    const update = () => {
      const now = session.state;
      if (apply) apply.disabled = !canRestart(now);
      save.textContent = review ? "Confirm staged Save" : "Save section";
      save.disabled = now.busy || restart.busy || now.conflict || !loaded(now) || now.view.requestedRevision === null || problems.length > 0 || !fields.some((field) => isChanged(now, field));
    };
    const parts: Node[] = [];

    if (state.localSingleUser && api.restart) {
      if (state.view.activationStatus === "restart_required" || restart.busy) {
        apply = createButton(document, "Apply saved settings and restart", { onClick: () => { if (canRestart(session.state) && loaded(session.state)) restart.start(session.state.view.requestedRevision!); } });
        apply.dataset.settingsRestart = "";
        parts.push(block(document, "Saved changes are waiting", "They take effect when the application restarts. Work in progress is finished first. Save or discard your drafts before you restart.", apply));
      }
    } else if (state.view.activationStatus === "restart_required") parts.push(text("p", "Saved changes are waiting for the operator to restart the application.", "settings-note"));

    if (section === "diagnostics") {
      const facts = text("dl", "", "settings-revisions");
      const built = version?.application.builtAt ? ` · Built ${new Date(version.application.builtAt).toLocaleDateString()}` : "";
      for (const [label, value] of [["Application version", version ? `${version.application.version}${built}` : "Not available"], ["Active revision", state.view.activeRevision ?? "Environment configuration"], ["Saved revision", state.view.requestedRevision ?? "Not initialized"]] as const) {
        const row = text("div");
        row.append(text("dt", label), text("dd", value));
        facts.append(row);
      }
      parts.push(facts);
    }
    if (problems.length) {
      const summary = text("div", "", "settings-validation"), list = text("ul");
      summary.setAttribute("role", "alert");
      summary.tabIndex = -1;
      list.append(...problems.map((problem) => text("li", problem)));
      summary.append(text("h3", "Check these values"), list);
      parts.push(summary);
    }
    const grid = text("div", "", "settings-fields");
    grid.append(...fields.map((field) => fieldRow(state, field, () => update())));
    parts.push(grid);

    const footer = text("div", "", "settings-actions"), buttons = text("div", "", "action-block-actions"), why = createField(document, "Reason for this change", { value: reason, maxLength: 1000 });
    why.dataset.focus = "reason";
    save = createButton(document, "", { kind: "primary", onClick: () => {
      if (save.disabled) return;
      if (!reason.trim()) { problems = [MISSING_REASON]; render(".settings-validation"); return; }
      if (!review && (section === "sharing" || section === "performance")) { review = true; render(); root.querySelector<HTMLElement>(".settings-review")?.focus(); return; }
      review = false;
      void session.save(keys, reason);
    } });
    save.dataset.settingsSave = "";
    why.addEventListener("input", () => {
      reason = why.value;
      if (!reason.trim() || problems.length !== 1 || problems[0] !== MISSING_REASON) return;
      problems = [];
      root.querySelector(".settings-validation")?.remove();
      update();
    });
    buttons.append(save,
      createButton(document, state.conflict ? "Discard all drafts and reload" : "Discard section draft", { disabled: blocked, onClick: () => {
        settled();
        typing = false;
        session.discard(keys);
        if (state.conflict) void session.load();
      } }),
      createButton(document, "Preview safe defaults", { kind: "quiet", disabled: blocked || !state.view.resetDefaults, onClick: () => { resetPreview = !resetPreview; review = false; render(); } }));
    footer.append(why, buttons);
    if (!state.view.resetDefaults) footer.append(text("p", "Safe defaults are unavailable under the current deployment policy.", "settings-note"));
    parts.push(footer);
    if (resetPreview && state.view.resetDefaults) {
      const defaults = state.view.resetDefaults;
      parts.push(comparison("Preview safe seeded defaults", "", fields.map((field) => `${fieldLabel(field)}: ${readableValue(field, settingsValue(state.draft, field.key))} → ${readableValue(field, settingsValue(defaults, field.key))}`),
        createButton(document, "Use defaults in draft", { onClick: () => {
          resetPreview = false;
          editing = true;
          try { for (const field of fields) if (field.lockReason !== "deployment_disabled") session.edit(field.key, settingsValue(defaults, field.key)); } finally { editing = false; }
          render();
        } })));
    }
    if (review) parts.push(comparison("Review staged policy changes", "These changes affect the whole installation. Confirming saves them for the next restart; what runs now stays unchanged.",
      fields.filter((field) => isChanged(state, field)).map((field) => `${fieldLabel(field)}: ${readableValue(field, savedValue(state, field))} → ${readableValue(field, settingsValue(state.draft, field.key))}`)));
    update();
    return parts;
  }

  /** `next` gets the focus. Without it, the control that has the focus gets it again. */
  function render(next?: string): void {
    if (disposed) return;
    const focus = (document.activeElement as HTMLElement | null)?.dataset?.focus, state = session.state, parts: Node[] = [];
    typing = false;
    if (!state.unlocked) forget();
    parts.push(text("p", state.localSingleUser ? "These settings apply to the whole installation. Saved changes wait until you restart the application."
      : "These settings apply to the whole installation. Saved changes wait until the operator restarts it. Stories and campaigns do not change.", "settings-note"));
    if (state.message) parts.push(announce(state.message, state.conflict ? "alert" : "status"));
    if (restart.message) parts.push(announce(restart.message));
    if (!state.unlocked) {
      if (state.busy) parts.push(text("p", "Checking installation access…"));
      else if (state.localSingleUser) parts.push(text("p", "Local installation access is unavailable. Reload Settings to retry."));
      else if (!state.managementEnabled) parts.push(text("p", "Installation management is locked. It requires HTTPS and deployment-provisioned operator access. Your personal and campaign settings remain available."));
      else parts.push(unlockForm());
    } else {
      if (!state.localSingleUser) { const lock = createButton(document, "Lock installation settings", { onClick: () => { void session.logout(); } }); lock.classList.add("settings-lock"); parts.push(lock); }
      if (loaded(state)) parts.push(...editor(state));
      else parts.push(text("p", state.busy ? "Loading installation settings…" : "Installation values are unavailable."));
    }
    root.replaceChildren(...parts);
    const selector = next ?? (focus && `[data-focus="${focus}"]`), again = selector ? root.querySelector<HTMLElement>(selector) : null;
    if (again) void focusWhenReady(again);
  }

  const guard = (event: BeforeUnloadEvent) => { if (drafts(session.state)) { event.preventDefault(); event.returnValue = ""; } };
  /** The access of an operator ends with the account that used it. Merely leaving the page keeps it. */
  const signOut = () => { void session.logout(); };
  view.addEventListener("beforeunload", guard);
  view.addEventListener("app-identity-changed", signOut);
  const unsubscribe = session.subscribe(() => { if (!editing && !typing) render(); });
  void session.load();
  restart.resume();
  if (section === "diagnostics") void meta().then((value) => { version = value; if (!typing) render(); }, () => undefined);
  const expiry = view.setInterval(() => {
    const { expiresAt } = session.state;
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) { typing = false; void session.logout(); }
  }, 1000);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      forget();
      restart.dispose();
      view.clearInterval(expiry);
      view.removeEventListener("beforeunload", guard);
      view.removeEventListener("app-identity-changed", signOut);
      unsubscribe();
      session.dispose();
      root.replaceChildren();
    }
  };
}
