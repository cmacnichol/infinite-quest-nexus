import { problemText } from "../ui/blocks.js";
import { confirmAction, confirmDiscard } from "../ui/confirm-dialog.js";
import { createButton, createField } from "../ui/controls.js";
import type { PromptSettingsApi } from "./owner-settings-api.js";
import "./prompt-editor.css";

type Library = Awaited<ReturnType<PromptSettingsApi["list"]>>;
type Template = Library["templates"][number];
type PromptKey = Parameters<PromptSettingsApi["save"]>[0]["key"];

export interface PromptEditorOptions {
  /** The campaign whose own prompts are edited. Without one it is the player's defaults for all campaigns. */
  readonly campaignId?: string | undefined;
  /** The prompt that is open first. */
  readonly promptKey?: string | null;
  /** The page asks before it is left while a text has unsaved changes. */
  unsaved(source: object, changed: boolean): void;
}

const SOURCES = { shipped: "Shipped default", application: "Your default", campaign: "Only this campaign" } as const;

/** The instructions that go to the models. The list is on one side, the open one on the other. */
export function mountPromptEditor(root: HTMLElement, ports: Pick<PromptSettingsApi, "list" | "save" | "reset" | "preview">, options: PromptEditorOptions): { dispose(): void } {
  const document = root.ownerDocument, view = document.defaultView!, controller = new AbortController(), { signal } = controller;
  const { campaignId } = options, scope = campaignId ? "campaign" as const : "application" as const, target = campaignId ? { scope, campaignId } : { scope };
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  };
  let library: readonly Template[] = [], selected = options.promptKey ?? "", saved = "", busy = false, previewShown = false, previewRequest = 0, previewTimer = 0;

  const element = node("div", "prompt-editor"), status = node("p", "prompt-editor-status"), columns = node("div", "prompt-editor-columns");
  status.setAttribute("role", "status");
  const say = (text: string) => { if (status.textContent !== text) status.textContent = text; };

  const side = node("div", "prompt-editor-list"), search = createField(document, "Find a prompt", { type: "search", placeholder: "Story, illustration, import…" }), list = node("nav");
  list.setAttribute("aria-label", "Prompts");
  search.addEventListener("input", () => drawList());
  side.append(search, list);

  const form = node("form", "prompt-editor-form"), title = node("h3"), description = node("p"), facts = node("p", "prompt-editor-facts"), warning = node("p", "prompt-editor-warning"), shape = node("details"), shapeText = node("pre");
  title.tabIndex = -1;
  warning.textContent = "The story cannot go on without this prompt. Wrong instructions can stop turns from being written or checked.";
  shapeText.tabIndex = 0;
  shape.append(node("summary", "", "Rules that are added to it"), node("p", "", "The application adds these rules for the form of the answer. They cannot be changed."), shapeText);
  const content = createField(document, "Instructions", { rows: 14, required: true });
  const save = createButton(document, "Save prompt", { kind: "primary", submit: true });
  const discard = createButton(document, "Discard edits", { onClick: () => { content.value = saved; edited(); content.focus(); } });
  const reset = createButton(document, campaignId ? "Use my default" : "Restore shipped default", { onClick: () => { void restore(); } });
  const resetCampaigns = createButton(document, "Reset all campaigns to my default", { kind: "quiet", onClick: () => { void restoreCampaigns(); } });
  const showPreview = createButton(document, "", { onClick: () => { previewShown = !previewShown; drawPreview(); } });
  const preview = node("section", "prompt-editor-preview"), previewFacts = node("p"), previewText = node("div");
  preview.setAttribute("aria-label", "Sample request");
  previewFacts.setAttribute("role", "status");
  preview.append(node("h4", "", "Sample request"), previewFacts, previewText);
  const actions = node("div", "prompt-editor-actions");
  actions.append(save, discard, reset, resetCampaigns, showPreview);
  form.append(title, description, facts, warning, content, shape, actions, preview);
  columns.append(side, form);
  element.append(node("p", "prompt-editor-note", campaignId
    ? "A prompt that you change here is used only in this campaign. All others follow your defaults."
    : "These are your defaults for all campaigns. A campaign can have its own version of a prompt, on its Prompts page."), columns);
  root.replaceChildren(element);
  form.hidden = true;
  element.insertBefore(status, columns);

  /** The server always answers with all of them. */
  const usable = (all: readonly Template[]) => campaignId ? all.filter((template) => template.campaignOverrideAllowed) : all;
  const current = () => library.find((template) => template.key === selected);
  const changed = () => Boolean(current()) && content.value !== saved;
  const enable = () => {
    const template = current(), dirty = changed();
    // A text that was saved for earlier rules has to be saved again as it is.
    save.disabled = busy || (!dirty && template?.compatibility?.acknowledged !== false);
    discard.hidden = !dirty;
    reset.disabled = busy || template?.effectiveSource !== scope;
    resetCampaigns.hidden = Boolean(campaignId) || !template?.campaignOverrideAllowed;
    resetCampaigns.disabled = busy;
  };
  function edited(): void {
    options.unsaved(element, changed());
    enable();
    view.clearTimeout(previewTimer);
    if (previewShown) previewTimer = view.setTimeout(() => { void loadPreview(); }, 250);
  }
  content.addEventListener("input", () => { if (!busy) say(""); edited(); });

  function drawList(): void {
    const words = search.value.trim().toLowerCase(), shown = library.filter((template) => !words || `${template.title} ${template.category} ${template.description}`.toLowerCase().includes(words));
    const groups = [...new Set(shown.map((template) => template.category))].map((category) => {
      const group = node("section");
      group.append(node("h3", "", category), ...shown.filter((template) => template.category === category).map((template) => {
        const link = node("a"), address = new URL(view.location.href);
        address.searchParams.set("prompt", template.key);
        link.href = `${address.pathname}${address.search}`;
        link.dataset.promptKey = template.key;
        if (template.key === selected) link.setAttribute("aria-current", "true");
        link.append(node("span", "", template.title), node("small", "", SOURCES[template.effectiveSource]));
        link.addEventListener("click", (event) => {
          if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          void choose(template.key, link);
        });
        return link;
      }));
      return group;
    });
    list.replaceChildren(...groups.length ? groups : [node("p", "", "No prompt fits this search.")]);
  }
  /** `load` brings the saved text into the field. Without it the player's text stays. */
  function draw(load: boolean): void {
    drawList();
    const template = current();
    form.hidden = !template;
    if (!template) return;
    title.textContent = template.title;
    description.textContent = template.description;
    facts.textContent = [`${SOURCES[template.effectiveSource]}.`, `At most ${template.maxLength.toLocaleString()} characters.`,
      template.variables.length ? `These names are replaced: ${template.variables.map((name) => `{{${name}}}`).join(", ")}.` : ""].filter(Boolean).join(" ");
    warning.hidden = template.category !== "Story Engine";
    content.setAttribute("maxlength", String(template.maxLength));
    shape.hidden = !template.compatibility;
    if (template.compatibility) shapeText.textContent = template.compatibility.requiredShapePreview;
    if (template.compatibility?.acknowledged === false) content.setAttribute("hint", "This text was saved for earlier rules. Save it again before a turn can use it."); else content.removeAttribute("hint");
    if (load) { saved = template.effectiveContent; content.value = saved; }
    edited();
  }
  async function choose(key: string, link: HTMLElement): Promise<void> {
    if (key === selected || busy) return;
    if (changed() && !await confirmDiscard(document, "Discard your changes to this prompt?", undefined, link)) return;
    if (signal.aborted) return;
    selected = key;
    const address = new URL(view.location.href);
    address.searchParams.set("prompt", key);
    view.history?.replaceState(null, "", `${address.pathname}${address.search}`);
    say("");
    draw(true);
    title.focus();
  }

  /** The server answers with all prompts. What was typed in the meantime stays. */
  function accept(next: Library, sent: string): void {
    library = usable(next.templates);
    const typed = content.value !== sent;
    draw(!typed);
    if (typed) { saved = current()?.effectiveContent ?? sent; edited(); }
  }
  async function change(work: () => Promise<string>): Promise<void> {
    if (busy) return;
    busy = true;
    enable();
    say("Saving…");
    let result: string;
    try { result = await work(); } catch (error) { result = problemText(error); }
    busy = false;
    if (signal.aborted) return;
    say(result);
    enable();
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const template = current(), text = content.value;
    if (!template || save.disabled || form.reportValidity?.() === false) return;
    void change(async () => {
      const { library: next } = await ports.save({ key: template.key as PromptKey, ...target, content: text }, signal);
      if (!signal.aborted) accept(next, text);
      return changed() ? "Prompt saved. You have further unsaved changes." : "Prompt saved. It is used for everything that is queued from now on.";
    });
  });
  async function restore(): Promise<void> {
    const template = current();
    if (!template || !await confirmAction(document, {
      title: campaignId ? `Use your default for “${template.title}”?` : `Restore “${template.title}”?`,
      message: campaignId ? "The version of this campaign is removed." : "Your version is removed, and the one that came with the application is used again.", confirm: campaignId ? "Use my default" : "Restore", kind: "danger"
    }, reset) || signal.aborted) return;
    const text = content.value;
    await change(async () => {
      const { library: next } = await ports.reset({ key: template.key as PromptKey, ...target }, signal);
      saved = text;
      if (!signal.aborted) accept(next, text);
      return campaignId ? "This campaign now uses your default." : "The shipped default is used again.";
    });
  }
  async function restoreCampaigns(): Promise<void> {
    const template = current();
    if (!template) return;
    if (changed()) { say("Save or discard your changes first."); return; }
    if (!await confirmAction(document, {
      title: `Reset “${template.title}” in all campaigns?`, message: "Every campaign that has its own version of this prompt uses your default again. This cannot be undone.",
      details: ["Other prompts do not change.", "What is already queued keeps the prompt it has."], confirm: "Reset all campaigns", kind: "danger"
    }, resetCampaigns) || signal.aborted) return;
    await change(async () => {
      await ports.reset({ key: template.key as PromptKey, scope: "application", allCampaigns: true }, signal);
      return `All campaigns now use your default for “${template.title}”.`;
    });
  }

  function drawPreview(): void {
    showPreview.textContent = previewShown ? "Hide sample request" : "Preview sample request";
    showPreview.setAttribute("aria-expanded", String(previewShown));
    preview.hidden = !previewShown;
    if (previewShown) void loadPreview();
  }
  async function loadPreview(): Promise<void> {
    const template = current(), request = ++previewRequest, live = () => !signal.aborted && request === previewRequest;
    if (!template) return;
    previewFacts.textContent = "Building the sample request…";
    try {
      const result = await ports.preview({ key: template.key as PromptKey, content: content.value, ...(campaignId ? { campaignId } : {}) }, signal);
      if (!live()) return;
      const unknown = result.unresolvedVariables;
      previewFacts.textContent = `About ${result.estimatedTokens.toLocaleString()} tokens, with sample data. It is not sent to a provider.${unknown.length ? ` These names are not known: ${unknown.map((name) => `{{${name}}}`).join(", ")}.` : ""}`;
      previewText.replaceChildren(...result.sections.flatMap((section) => {
        const text = node("pre", "", section.content);
        text.tabIndex = 0;
        return [node("h5", "", `${section.label} (${section.role})`), text];
      }));
    } catch (error) { if (live()) { previewFacts.textContent = problemText(error); previewText.replaceChildren(); } }
  }
  drawPreview();

  const load = async () => {
    say("Loading the prompts…");
    try {
      const { templates } = await ports.list(campaignId ?? "", signal);
      if (signal.aborted) return;
      library = usable(templates);
      if (!current()) selected = library[0]?.key ?? "";
      say("");
      draw(true);
    } catch (error) {
      if (signal.aborted) return;
      say(`The prompts could not be loaded. ${problemText(error)}`);
      list.replaceChildren(createButton(document, "Try again", { onClick: () => { void load(); } }));
    }
  };
  void load();
  return {
    dispose() {
      controller.abort();
      document.querySelector<HTMLDialogElement>("dialog.confirm-action[open]")?.close();
      view.clearTimeout(previewTimer);
      options.unsaved(element, false);
      root.replaceChildren();
    }
  };
}
