import type { SafeProviderProfileView, WorldSummary } from "@infinite-quest/contracts";
import { createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { createOwnerSettingsApis } from "../settings/owner-settings-api.js";
import { storyPlayerPath } from "../story-route.js";
import { problemText } from "../ui/blocks.js";
import { createButton, createCheckbox, createField, createRadioGroup, createSelect, holdControls, setSelectOptions, type ChoiceOption } from "../ui/controls.js";
import { createFileField } from "../ui/file-field.js";
import { loadWorld } from "../world-editor-api.js";
import { worldEditorPath } from "../world-editor-model.js";
import { versionOptions, type PublishedVersion } from "../worlds/world-api.js";
import { checkImport, problemCode, type CheckedImport, type ImportChoices, type ImportOutcome, type ImportWatcher } from "./import-check.js";
import type { ImportSource, SourceKind } from "./import-source.js";
import { describeBrowserStory, readBrowserStory } from "./legacy-story.js";
import "./imports.css";

export interface ImportPorts {
  readonly check: typeof checkImport;
  worlds(signal: AbortSignal): Promise<readonly Pick<WorldSummary, "id" | "title" | "status" | "latestVersionId">[]>;
  versions(worldId: string, signal: AbortSignal): Promise<readonly PublishedVersion[]>;
  providers(signal: AbortSignal): Promise<readonly Pick<SafeProviderProfileView, "id" | "name" | "providerRole" | "enabled" | "isDefault" | "defaultModel">[]>;
  models(providerId: string, signal: AbortSignal): Promise<readonly ChoiceOption[]>;
  browserStory(): string | null;
}

function importPorts(document: Document): ImportPorts {
  const api = createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() }), settings = createOwnerSettingsApis();
  return {
    check: checkImport,
    worlds: async (signal) => (await api.worlds.list(signal)).worlds,
    versions: async (worldId, signal) => (await loadWorld(worldId, signal)).versions,
    providers: async (signal) => (await settings.providers.list(signal)).providers,
    models: async (providerId, signal) => (await settings.providers.campaignModels(providerId, "text", signal)).models.map(({ id, displayName, loaded, instanceId }) =>
      ({ value: loaded && typeof instanceId === "string" ? instanceId : id, label: `${displayName}${loaded ? " (loaded)" : ""}` })),
    browserStory: () => readBrowserStory(document)
  };
}

const KINDS: readonly ChoiceOption[] = [
  { value: "auto", label: "Find out from the content" }, { value: "world_json", label: "Infinite Worlds world (JSON)" }, { value: "story_text", label: "Infinite Worlds story (text)" },
  { value: "world_text", label: "Infinite Worlds world (text)" }, { value: "cyoa_json", label: "Choose Your Own Adventure from Writing.com (JSON)" }
];
const OWN = "own", OTHER = "other";

/** Brings in a world or a campaign from a file or from copied text. The player sees what is in it before anything is saved. */
export function mountImportPanel(document: Document, given: Partial<ImportPorts> = {}): { readonly element: HTMLElement; dispose(): void } {
  const ports = { ...importPorts(document), ...given }, page = new AbortController();
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => { const node = document.createElement(tag); if (className) node.className = className; node.textContent = text; return node; };
  let source: ImportSource | null = null, checked: CheckedImport | null = null, reading = new AbortController(), checking = false, importing = false, readFor: string | null = null, listedModels = "", worlds: Promise<void> | null = null, providers: Promise<void> | null = null, defaultModels = new Map<string, string>();

  const element = el("section", "import-panel"), heading = el("h2", "", "Import a world or a campaign");
  element.id = "import";
  heading.id = "import-heading";
  element.setAttribute("aria-labelledby", heading.id);

  const file = createFileField(document, "File", { accept: ".zip,.story,.json,.txt,application/zip,application/json,text/plain", hint: "A campaign backup, an exported world, or an export from Infinite Worlds or Writing.com.", onChoose: (chosen) => start({ name: chosen.name, file: chosen, text: "" }) });
  const kind = createSelect(document, "What it is", KINDS, "auto");
  kind.dataset.importField = "kind";
  const paste = createButton(document, "Paste the text instead", { onClick: () => showPaste(Boolean(pasteForm.hidden)) });
  paste.setAttribute("aria-expanded", "false");
  const pasteForm = el("form", "import-paste"), pasted = createField(document, "Copied text", { rows: 8, hint: "Paste the whole export, from the first to the last character." });
  pasted.dataset.importField = "text";
  pasted.setAttribute("spellcheck", "false");
  pasteForm.hidden = true;
  pasteForm.append(pasted, createButton(document, "Check the text", { kind: "primary", submit: true }));
  const inBrowser = ports.browserStory(), browserStory = describeBrowserStory(inBrowser);
  const actions = el("div", "action-block-actions");
  actions.append(paste, ...(browserStory ? [createButton(document, `Import the story in this browser: ${browserStory}`, { onClick: () => { kind.value = "auto"; start({ name: "browser-local-storage.story", file: null, text: inBrowser! }); } })] : []));
  const fields = el("div", "import-source"), status = el("p", "import-status");
  fields.append(file.element, kind);
  status.setAttribute("role", "status");

  const found = el("section", "import-found"), foundTitle = el("h3"), facts = el("dl"), characters = el("ul", "import-characters"), notes = el("ul", "import-notes"), options = el("div", "import-choices");
  found.hidden = true;
  found.setAttribute("aria-label", "What is in it");
  const destination = createRadioGroup(document, "Where the campaign goes", [{ value: OWN, label: "Into the world that comes with it" }, { value: OTHER, label: "Into a world I already have" }], OWN);
  const world = createSelect(document, "World", [], ""), version = createSelect(document, "Version", [], ""), character = createSelect(document, "Player character of this story", [], "");
  const provider = createSelect(document, "Text provider", [], ""), model = createSelect(document, "Model", [], "");
  const writeLast = createCheckbox(document, "Write choices for the last turn", false, "The text provider adds the choices that the export leaves out."), illustrateLast = createCheckbox(document, "Illustrate the last turn");
  for (const [name, control] of Object.entries({ destination, world, version, character, provider, model, "write-last": writeLast, "illustrate-last": illustrateLast })) control.dataset.importField = name;
  const noProvider = el("p", "", "Without a text provider this cannot be done. "), toProviders = el("a", "", "Open the provider settings");
  toProviders.href = "/app/settings?section=providers";
  noProvider.append(toProviders);
  const go = createButton(document, "Import", { kind: "primary", onClick: () => void run() }), again = createButton(document, "Check again", { onClick: () => void check() }), foundActions = el("div", "action-block-actions"), retry = el("div", "action-block-actions");
  go.dataset.action = "import";
  retry.hidden = true;
  retry.append(again);
  const progress = el("div", "import-progress"), bar = document.createElement("progress"), step = el("span");
  bar.max = 100;
  bar.setAttribute("aria-label", "Progress of the import");
  progress.hidden = true;
  progress.append(bar, step);
  options.append(destination, world, version, character, writeLast, illustrateLast, provider, model, noProvider);
  foundActions.append(go);
  found.append(foundTitle, facts, characters, notes, options, progress, foundActions);

  const done = el("section", "import-done"), doneText = el("p"), doneLinks = el("div", "action-block-actions");
  done.hidden = true;
  doneText.tabIndex = -1;
  done.append(doneText, doneLinks);
  element.append(heading, el("p", "", "You see what is in it before anything is saved."), fields, actions, pasteForm, status, retry, found, done);

  const say = (text: string, error = false) => { status.textContent = text; status.dataset.state = error ? "error" : "info"; };
  function showPaste(open: boolean): void {
    pasteForm.hidden = !open;
    paste.setAttribute("aria-expanded", String(open));
    if (open) pasted.focus();
  }

  function start(next: Omit<ImportSource, "kind">): void {
    source = { ...next, kind: kind.value as SourceKind };
    destination.value = OWN;
    for (const control of [world, version, character]) setSelectOptions(control, [], "");
    writeLast.checked = illustrateLast.checked = false;
    worlds = null;
    checked = null;
    found.hidden = done.hidden = true;
    void check();
  }

  const elsewhere = () => checked?.asks.destination === "required" || (checked?.asks.destination === "optional" && destination.value === OTHER);
  const target = () => elsewhere() ? version.value ?? "" : "";
  const needsProvider = () => Boolean(checked?.asks.provider || (checked?.asks.lastTurn && writeLast.checked));
  const choices = (): ImportChoices => ({
    worldVersionId: target(), characterId: character.value ?? "", providerId: provider.value ?? "", model: model.value ?? "", writeLastChoices: writeLast.checked, illustrateLastTurn: illustrateLast.checked
  });
  const watcher = (signal: AbortSignal): ImportWatcher => ({
    signal, waiting: () => { if (!signal.aborted) say("The server takes only a few requests a minute. This goes on by itself in a moment…"); },
    progress(percent, message) { progress.hidden = false; bar.value = percent; step.textContent = `${percent}% ${message}`; }
  });

  /** What the player still has to do, or an empty text. */
  function missing(): string {
    if (!checked) return "Choose a file first.";
    if (elsewhere() && !world.value) return "Choose the world it goes into.";
    if (elsewhere() && !version.value) return "Choose the version it goes into.";
    if (needsProvider() && !provider.value) return "A text provider is needed for this.";
    if (!checked.ready) return "This cannot be imported. The notes say why.";
    return checked.asks.character && !character.value ? "Choose the player character of this story." : "";
  }

  /** Shows what was found. */
  function show(result: CheckedImport): void {
    checked = result;
    foundTitle.textContent = result.title;
    facts.replaceChildren(...result.facts.flatMap(([label, value]) => [el("dt", "", label), el("dd", "", value)]));
    characters.replaceChildren(...result.characters.map((text) => el("li", "", text)));
    notes.replaceChildren(...result.notes.map((text) => el("li", "", text)));
    characters.hidden = !result.characters.length;
    notes.hidden = !result.notes.length;
    const cast = result.asks.character;
    setSelectOptions(character, cast ? [{ value: "", label: "Choose the character", disabled: true }, ...cast.options.map(({ id, name }) => ({ value: id, label: name }))] : [], cast?.selected ?? "");
  }

  /** Brings the choices and the button in line with what was found and chosen. */
  function draw(): void {
    const asks = checked?.asks ?? {};
    found.hidden = !checked;
    destination.hidden = asks.destination !== "optional";
    world.hidden = !elsewhere();
    version.hidden = !elsewhere() || !world.value;
    character.hidden = !asks.character;
    writeLast.hidden = illustrateLast.hidden = !asks.lastTurn;
    provider.hidden = !needsProvider();
    model.hidden = noProvider.hidden = !needsProvider();
    if (provider.value) noProvider.hidden = true; else model.hidden = true;
    options.hidden = [...options.children].every((item) => (item as HTMLElement).hidden);
    go.disabled = checking || importing || missing() !== "";
    if (elsewhere()) worlds ??= loadWorlds();
    if (!model.hidden && listedModels !== provider.value) loadModels(provider.value!);
  }

  /** Follows a choice that needs no new look at the source. */
  function chosen(): void {
    draw();
    if (!checking) say(missing() || "Ready to import.");
  }

  async function check(): Promise<void> {
    if (!source || importing) return;
    reading.abort();
    const { signal } = reading = new AbortController();
    checking = true;
    // "Check again" also stands for worlds that could not be loaded.
    if (!retry.hidden && !world.value) worlds = null;
    retry.hidden = true;
    readFor = target();
    draw();
    say("Reading it. Nothing is saved yet…");
    try {
      await (providers ??= loadProviders());
      if (signal.aborted) return;
      const result = await ports.check(source, choices(), watcher(signal));
      if (signal.aborted) return;
      show(result);
      checking = false;
      chosen();
    } catch (error) {
      if (signal.aborted) return;
      checking = false;
      readFor = null;
      // What was found before stays, so another world can be chosen.
      if (checked) checked = { ...checked, ready: false };
      draw();
      retry.hidden = false;
      say(problemText(error), true);
    }
  }

  /** Reads the source again when it goes into another world than the one it was read for. */
  function chooseTarget(): void {
    if (elsewhere() && !version.value) { reading.abort(); checking = false; readFor = null; chosen(); }
    else if (target() !== readFor) void check();
    else chosen();
  }

  async function loadWorlds(): Promise<void> {
    setSelectOptions(world, [{ value: "", label: "Loading worlds…", disabled: true }], "");
    try {
      const usable = (await ports.worlds(page.signal)).filter((item) => item.status !== "archived" && item.latestVersionId);
      setSelectOptions(world, [{ value: "", label: usable.length ? "Choose a world" : "There is no published world yet", disabled: true }, ...usable.map(({ id, title }) => ({ value: id, label: title }))], "");
    } catch (error) {
      if (page.signal.aborted) return;
      setSelectOptions(world, [{ value: "", label: "The worlds could not be loaded", disabled: true }], "");
      retry.hidden = false;
      say(`The worlds could not be loaded. ${problemText(error)}`, true);
    }
  }

  async function chooseWorld(): Promise<void> {
    const worldId = world.value ?? "";
    setSelectOptions(version, [], "");
    draw();
    try {
      const versions = versionOptions(await ports.versions(worldId, page.signal));
      if (world.value !== worldId || page.signal.aborted) return;
      setSelectOptions(version, versions, versions[0]?.value ?? "");
      chooseTarget();
    } catch (error) {
      if (page.signal.aborted || world.value !== worldId) return;
      // The world can then be chosen again.
      setSelectOptions(world, [...world.querySelectorAll("wa-option")].map((option) => ({ value: option.getAttribute("value")!, label: option.textContent!, disabled: option.hasAttribute("disabled") })), "");
      draw();
      say(`The versions could not be loaded. ${problemText(error)}`, true);
    }
  }

  async function loadProviders(): Promise<void> {
    try {
      const usable = (await ports.providers(page.signal)).filter((item) => item.providerRole === "text" && item.enabled);
      defaultModels = new Map(usable.map((item) => [item.id, item.defaultModel ?? ""]));
      setSelectOptions(provider, usable.length ? usable.map(({ id, name }) => ({ value: id, label: name })) : [{ value: "", label: "There is no text provider yet", disabled: true }], (usable.find((item) => item.isDefault) ?? usable[0])?.id ?? "");
    } catch {
      // Most imports need none. The next check asks again.
      providers = null;
      setSelectOptions(provider, [{ value: "", label: "The text providers could not be loaded", disabled: true }], "");
    }
  }

  function loadModels(providerId: string): void {
    const usual = defaultModels.get(providerId), first = { value: "", label: usual ? `The usual one: ${usual}` : "The provider's usual one" };
    listedModels = providerId;
    setSelectOptions(model, [first], "");
    // Without the list, the usual model still works.
    void ports.models(providerId, page.signal).then((models) => { if (provider.value === providerId) setSelectOptions(model, [first, ...models], model.value ?? ""); }, () => undefined);
  }

  function finish({ message, worldId, campaignId }: ImportOutcome): void {
    const link = (label: string, href: string) => { const node = el("a", "", label); node.href = href; return node; };
    source = checked = null;
    file.input.value = "";
    kind.value = "auto";
    pasted.value = "";
    showPaste(false);
    draw();
    say("");
    doneText.textContent = message;
    doneLinks.replaceChildren(...(campaignId ? [link("Read the story", storyPlayerPath(campaignId)), link("Open the campaign", campaignEditorPath(campaignId))] : []), link("Open the world", worldEditorPath(worldId)));
    done.hidden = false;
    doneText.focus();
  }

  async function run(): Promise<void> {
    if (!checked || go.disabled || importing) return;
    importing = true;
    const release = holdControls(element);
    file.input.disabled = true;
    say("Importing…");
    try {
      const outcome = await checked.run(choices(), watcher(page.signal));
      release();
      if (!page.signal.aborted) finish(outcome);
    } catch (error) {
      release();
      if (page.signal.aborted) return;
      const stale = problemCode(error) === "archive-preview-stale";
      retry.hidden = !stale;
      say(stale ? "Too much time has passed since the file was checked. Check it again, then import it." : problemText(error), true);
      if (!stale) return;
      checked = { ...checked!, ready: false };
      // It was disabled during the import, and takes the focus only after it is drawn again.
      await (again as typeof again & { updateComplete?: Promise<unknown> }).updateComplete;
      again.focus();
    } finally {
      importing = false;
      file.input.disabled = false;
      progress.hidden = true;
      if (checked) draw();
    }
  }

  // A browser says nothing when the same file is chosen again, so a file that was refused and then corrected would do nothing.
  file.input.addEventListener("click", () => { if (!checked) file.input.value = ""; });
  pasteForm.addEventListener("submit", (event) => { event.preventDefault(); if (pasted.value.trim()) start({ name: "pasted-text", file: null, text: pasted.value }); else { say("Paste the text first.", true); pasted.focus(); } });
  kind.addEventListener("change", () => { if (source) start(source); });
  destination.addEventListener("change", chooseTarget);
  world.addEventListener("change", () => void chooseWorld());
  version.addEventListener("change", chooseTarget);
  for (const control of [character, provider, model, writeLast, illustrateLast]) control.addEventListener("change", chosen);

  return { element, dispose() { page.abort(); reading.abort(); } };
}
