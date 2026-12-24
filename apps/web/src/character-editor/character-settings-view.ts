import { CHARACTER_MATCHING_FIELD_LABEL, CHARACTER_MATCHING_HELP, CHARACTER_TRACKING_DEFAULT_LABEL, CHARACTER_TRACKING_FIELD_LABEL, EDITING_OFF_REASON, TRACKING_PROVIDER_FIELD_LABEL, TRACKING_PROVIDER_HELP, matchingSettingView, trackingProviderView, trackingSettingView, type TrackingProviderChoice } from "@infinite-quest/client-core";
import type { CampaignCastApi } from "@infinite-quest/client-web";
import type { AuxiliaryModelChoice, CampaignTrackingDefault, CharacterMatchingSetting, CharactersWorkspaceStatus, CharacterTrackingProviderChoice, CharacterTrackingSetting } from "@infinite-quest/contracts";

/** The automatic settings are null until the status is read: the host's campaign does not carry them. */
type Settings = { characterTracking: CharacterTrackingSetting | null; characterMatching: CharacterMatchingSetting | null; autoFleshOutNewCharacters: boolean | null; autoPhotoNewCharacters: boolean | null };
type Choice = { characterTracking?: CharacterTrackingSetting; characterMatching?: CharacterMatchingSetting; autoFleshOutNewCharacters?: boolean; autoPhotoNewCharacters?: boolean; characterTrackingProviderChoice?: CharacterTrackingProviderChoice };
export type CharacterSettingsOptions = {
  campaignId: string;
  /** The host's cached campaign. `refresh` reads it again, so it has to follow the host's own changes. */
  current: Pick<Settings, "characterTracking" | "characterMatching"> & Partial<Pick<Settings, "autoFleshOutNewCharacters" | "autoPhotoNewCharacters">>
    /** The tracking provider is absent from an older server, and then it is not drawn. */
    & { characterTrackingProviderChoice?: CharacterTrackingProviderChoice; auxiliaryModelChoice?: AuxiliaryModelChoice; textProviderProfileId?: string | null };
  /** The host's provider profiles. Absent on a host that has none: the Tracking provider is then not drawn. */
  providers?(): readonly TrackingProviderChoice[];
  api: Pick<CampaignCastApi, "workspaceStatus" | "nonCharacterRules" | "trackingDefault">;
  /** Saves one choice and updates the cached campaign. */
  save(patch: Choice): Promise<void>;
  /** False once the campaign is no longer shown: nothing is drawn or read after that. */
  isCurrent(): boolean;
};
const LABELS = { characterTracking: CHARACTER_TRACKING_FIELD_LABEL, characterMatching: CHARACTER_MATCHING_FIELD_LABEL, autoFleshOutNewCharacters: "Auto flesh out for new characters", autoPhotoNewCharacters: "Auto photo for new characters" };
const KEYS = ["characterTracking", "characterMatching", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"] as const;
const AUTOMATIC = ["autoFleshOutNewCharacters", "autoPhotoNewCharacters"] as const;

/** Character tracking and matching: each setting saves at once, one after the other. `refresh` reads the status and the rules; the host calls it when the section opens. */
export function mountCharacterSettings(host: HTMLElement, options: CharacterSettingsOptions): { refresh(): Promise<void>; dispose(): void } {
  const doc = host.ownerDocument, { api, campaignId } = options;
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => { const result = doc.createElement(tag); result.textContent = text; if (className) result.className = className; return result; };
  const button = (text: string, action: () => void) => { const result = node("button", text, "button secondary secondary-action"); result.type = "button"; result.addEventListener("click", action); return result; };
  const note = (text = "", id = "") => { const result = node("p", text, "field-note campaign-field-hint"); if (id) result.id = id; return result; };
  const resultLine = (name: string) => { const result = note(); result.dataset.result = name; result.setAttribute("role", "status"); return result; };
  let disposed = false;
  const live = () => !disposed && options.isCurrent();
  const problem = (error: unknown) => error instanceof Error ? error.message : String(error);

  /** `saved` is what the server holds; `chosen` is a newer choice that is still being saved. */
  const cached = (): Settings => ({ characterTracking: options.current.characterTracking ?? null, characterMatching: options.current.characterMatching ?? null, autoFleshOutNewCharacters: options.current.autoFleshOutNewCharacters ?? null, autoPhotoNewCharacters: options.current.autoPhotoNewCharacters ?? null });
  const saved = cached();
  let seen = cached();
  const chosen: Choice = {}, refused: Choice = {}, latest = { characterTracking: 0, characterMatching: 0, autoFleshOutNewCharacters: 0, autoPhotoNewCharacters: 0 };
  let status: CharactersWorkspaceStatus | undefined, statusRead = 0, statusSettled = false, pending = 0, queue = Promise.resolve(), drawnTracking = "";
  let rules: string[] | null = null, rulesFailed = false, rulesRead = 0, removing = false, drawnRules = "";

  const title = node("h3", "Character tracking and matching"); title.id = "character-settings-title";
  const trackingLabel = node("label", "", "campaign-field"), select = node("select"), trackingHelp = note("", "character-settings-tracking-help"), trackingLine = note("", "character-settings-tracking-line");
  trackingLabel.append(node("span", CHARACTER_TRACKING_FIELD_LABEL), select); select.setAttribute("aria-describedby", `${trackingHelp.id} ${trackingLine.id}`);
  // The Tracking provider, with a line that says which model the default is now and a button to check that model.
  const providerField = node("div"), providerLabel = node("label", "", "campaign-field"), providerSelect = node("select"), providerHelp = note(TRACKING_PROVIDER_HELP, "character-settings-provider-help"),
    providerWarning = note("", "character-settings-provider-warning"), providerResult = resultLine("tracking-provider");
  providerSelect.dataset.setting = "tracking-provider"; providerSelect.setAttribute("aria-describedby", `${providerHelp.id} ${providerWarning.id} character-settings-provider-default`);
  providerLabel.append(node("span", TRACKING_PROVIDER_FIELD_LABEL), providerSelect); providerField.append(providerLabel, providerHelp, providerWarning, providerResult);
  // The field's lines are laid out with the section's other lines, at the same spacing.
  providerField.style.display = "contents";
  const providerDefault = note("", "character-settings-provider-default"), providerCheck = button("", () => { void readDefault(true); });
  providerCheck.dataset.action = "check-tracking-default"; providerCheck.setAttribute("aria-describedby", providerDefault.id); providerWarning.before(providerDefault, providerCheck);
  const cachedProvider = () => options.current.characterTrackingProviderChoice ?? "default";
  let providerSaved = cachedProvider(), providerSeen = providerSaved, providerChosen: CharacterTrackingProviderChoice | null = null, providerLatest = 0, drawnProviders = "";
  let trackingDefault: CampaignTrackingDefault | null | undefined, defaultRead = 0, checking = false;
  const matching = node("fieldset"), matchingHelp = note(CHARACTER_MATCHING_HELP, "character-settings-matching-help"), matchingLine = note("", "character-settings-matching-line"), radios = new Map<CharacterMatchingSetting, HTMLInputElement>();
  matching.append(node("legend", CHARACTER_MATCHING_FIELD_LABEL)); matching.setAttribute("aria-describedby", `${matchingHelp.id} ${matchingLine.id}`);
  for (const option of matchingSettingView(undefined, null).options) {
    const label = node("label", "", "character-settings-choice"), radio = node("input"), help = note(option.help, `character-settings-${option.value}-help`);
    radio.type = "radio"; radio.name = "characterMatching"; radio.value = option.value; radio.setAttribute("aria-describedby", help.id);
    radio.addEventListener("change", () => { if (radio.checked) choose("characterMatching", option.value); });
    radios.set(option.value, radio); label.append(radio, node("span", option.label)); matching.append(label, help);
  }
  const automatic = node("div"), calls = note("", "character-settings-calls");
  const autoHelp = { autoFleshOutNewCharacters: "Makes one provider call for each new character. You review the result.", autoPhotoNewCharacters: "Makes a portrait for each new character. It is made again once, when the story or you describe the appearance later." };
  const autoChoices = AUTOMATIC.map(key => {
    const row = node("div"), label = node("label", "", "character-settings-choice"), input = node("input"), help = note(autoHelp[key], `character-settings-${key}-help`);
    input.type = "checkbox"; input.setAttribute("aria-describedby", `${help.id} ${calls.id}`); label.append(input, node("span", LABELS[key]));
    input.addEventListener("change", () => choose(key, input.checked)); row.append(label, help);
    return { key, row, input };
  });
  const ruleSection = node("section"), ruleHeading = node("h4", "Not characters"), ruleList = node("div");
  ruleHeading.id = "character-settings-rules"; ruleHeading.tabIndex = -1; ruleSection.setAttribute("aria-labelledby", ruleHeading.id);
  const results = { characterTracking: resultLine("tracking"), characterMatching: resultLine("matching"), autoFleshOutNewCharacters: resultLine("auto-flesh-out"), autoPhotoNewCharacters: resultLine("auto-photo"), rules: resultLine("rules") };
  matching.append(matchingHelp, matchingLine, results.characterMatching);
  for (const choice of autoChoices) { choice.row.append(results[choice.key]); automatic.append(choice.row); }
  automatic.append(calls);
  ruleSection.append(ruleHeading, note("These exact phrases are never suggested as new characters. Longer phrases and known names are not affected."), results.rules, ruleList);
  host.classList.add("character-settings"); host.setAttribute("aria-labelledby", title.id);
  host.replaceChildren(title, trackingLabel, trackingHelp, trackingLine, results.characterTracking, providerField, matching, automatic, ruleSection);
  providerSelect.addEventListener("change", () => chooseProvider(providerSelect.value));
  select.addEventListener("change", () => {
    const option = trackingSettingView(undefined, null).options.find(item => item.value === select.value);
    if (option) choose("characterTracking", option.value);
  });

  function drawSettings() {
    const tracking = trackingSettingView(status?.characterTracking, chosen.characterTracking ?? saved.characterTracking), reason = tracking.options.find(option => option.disabledReason)?.disabledReason ?? null;
    // A campaign without a level shows Installation default until one is chosen; it cannot go back to it.
    const choices: { value: string; label: string; disabled: boolean }[] = [...(tracking.value === null ? [{ value: "", label: CHARACTER_TRACKING_DEFAULT_LABEL, disabled: true }] : []), ...tracking.options.map(option => ({ ...option, disabled: option.disabledReason !== null }))];
    // Unchanged options stay, so a list the user has open is not drawn again.
    const drawn = JSON.stringify([choices, tracking.value]);
    if (drawn !== drawnTracking || select.value !== (tracking.value ?? "")) select.replaceChildren(...choices.map(choice => { const option = node("option", choice.label); option.value = choice.value; option.disabled = choice.disabled; if (choice.value === (tracking.value ?? "")) option.setAttribute("selected", ""); return option; }));
    drawnTracking = drawn; select.disabled = reason !== null; trackingHelp.textContent = tracking.help; trackingLine.textContent = reason ?? (status?.characterTracking?.setting === tracking.value ? tracking.statusLine : "");
    const choice = chosen.characterMatching ?? saved.characterMatching, view = matchingSettingView(status?.characterMatching, choice);
    for (const option of view.options) { const radio = radios.get(option.value)!; radio.checked = option.value === view.value; radio.disabled = option.disabledReason !== null; }
    // A status from before the shown choice says nothing about it.
    matchingLine.textContent = status?.characterMatching?.setting === choice ? view.statusLine : "";
    const made = status?.automaticCalls;
    // An older server does not report a setting that it does not have.
    for (const { key, row, input } of autoChoices) { const value = chosen[key] ?? saved[key]; row.hidden = value === null; input.checked = value === true; input.disabled = editingOff(); }
    automatic.hidden = autoChoices.every(choice => choice.row.hidden);
    calls.textContent = made ? `Automatic calls in this campaign: ${made.fleshOut} Flesh out, ${made.photo} photos.` : "";
  }
  const providerOffered = () => options.providers !== undefined && options.current.characterTrackingProviderChoice !== undefined;
  function drawProvider() {
    // Without a provider list, or with a campaign from an older server, there is nothing to choose.
    if (!providerOffered()) { if (providerField.parentNode) providerField.remove(); return; }
    if (!providerField.parentNode) host.insertBefore(providerField, matching);
    const view = trackingProviderView(options.providers!(), providerChosen ?? providerSaved, { trackingDefault, storyProfileId: options.current.textProviderProfileId,
      auxiliaryModelChoice: options.current.auxiliaryModelChoice, unexpired: expiresAt => Date.parse(expiresAt) > Date.now() }), drawn = JSON.stringify([view.options, view.value]);
    // Unchanged options stay, so a list the user has open is not drawn again.
    if (drawn !== drawnProviders || providerSelect.value !== view.value) providerSelect.replaceChildren(...view.options.map(choice => {
      const option = node("option", choice.label); option.value = choice.value; option.disabled = choice.disabled;
      if (choice.value === view.value) { option.setAttribute("selected", ""); option.selected = true; }
      return option;
    }));
    drawnProviders = drawn; providerWarning.textContent = view.warning ?? ""; providerDefault.textContent = view.defaultNote;
    if (view.check) providerCheck.textContent = view.check;
    // The button style sets a display of its own, so `hidden` alone does not hide it.
    providerCheck.hidden = view.check === null; providerCheck.style.display = providerCheck.hidden ? "none" : ""; providerCheck.disabled = checking;
  }
  /** Reads what the default means now. With `check` the server asks the Auxiliary model again first. */
  async function readDefault(check = false) {
    if (checking || !providerOffered()) return;
    const read = ++defaultRead;
    if (check) { checking = true; providerResult.textContent = "Checking… This can take a minute."; drawProvider(); }
    let next: CampaignTrackingDefault | null = null, error: unknown = null;
    try { next = await (check ? api.trackingDefault.check(campaignId) : api.trackingDefault.get(campaignId)); } catch (reason) { error = reason ?? new Error("The request failed."); }
    if (check) checking = false;
    if (read !== defaultRead || !live()) return;
    // A check that could not be made says nothing new about the model.
    if (next || !check) trackingDefault = next;
    if (check) providerResult.textContent = error ? `The model was not checked: ${problem(error)}` : next && !next.problem ? "The model can track characters." : "";
    drawProvider();
    if (check && providerCheck.hidden && (!doc.activeElement || doc.activeElement === doc.body || doc.activeElement === providerCheck)) providerSelect.focus();
  }
  /** Saved at once, in the same queue as the other settings. Editing being off does not disable it: it is the campaign's own setting. */
  function chooseProvider(value: CharacterTrackingProviderChoice) {
    const mine = ++providerLatest;
    pending++; providerChosen = value; providerResult.textContent = "Saving…"; drawProvider();
    queue = queue.then(async () => {
      let error: unknown = null;
      try { await options.save({ characterTrackingProviderChoice: value }); providerSaved = value; providerSeen = cachedProvider(); } catch (reason) { error = reason ?? new Error("The request failed."); }
      pending--;
      if (mine === providerLatest) {
        providerChosen = null;
        if (live()) providerResult.textContent = error ? `${TRACKING_PROVIDER_FIELD_LABEL} was not saved: ${problem(error)}` : `${TRACKING_PROVIDER_FIELD_LABEL} saved. It applies to turns from now on.`;
      }
      if (!live()) return;
      drawProvider();
      if (!pending) void readStatus();
    });
  }
  const savedLine = (key: keyof Settings) => `${LABELS[key]} saved. It applies to ${AUTOMATIC.some(item => item === key) ? "characters added" : "turns"} from now on.`;
  function choose<K extends keyof Settings>(key: K, value: NonNullable<Settings[K]>) {
    const mine = ++latest[key], patch = { [key]: value } as Choice;
    // A status read from before this choice has nothing to say about it; a new one follows the last save.
    pending++; statusRead++; delete refused[key]; Object.assign(chosen, patch); results[key].textContent = "Saving…"; drawSettings();
    queue = queue.then(async () => {
      let error: unknown = null;
      try { await options.save(patch); Object.assign(saved, patch); seen = cached(); } catch (reason) { error = reason ?? new Error("The request failed."); }
      pending--;
      if (mine === latest[key]) {
        delete chosen[key];
        if (error) Object.assign(refused, patch);
        if (live()) results[key].textContent = error ? `${LABELS[key]} was not saved: ${problem(error)}` : savedLine(key);
      }
      if (!live()) return;
      drawSettings();
      if (!pending) void readStatus();
    });
  }
  async function readStatus() {
    const read = ++statusRead;
    const next = await api.workspaceStatus(campaignId).catch(() => undefined);
    if (read !== statusRead || !live()) return;
    // A failed read keeps the limits that are known.
    status = next ?? status; statusSettled = true;
    if (next?.characterTracking) saved.characterTracking = next.characterTracking.setting;
    if (next?.characterMatching) saved.characterMatching = next.characterMatching.setting;
    if (next?.newCharacters) { saved.autoFleshOutNewCharacters = next.newCharacters.autoFleshOut; saved.autoPhotoNewCharacters = next.newCharacters.autoPhoto ?? null; }
    // A save that reported an error can still have reached the server.
    for (const key of KEYS) { if (next && refused[key] !== undefined && refused[key] === saved[key]) results[key].textContent = savedLine(key); delete refused[key]; }
    drawSettings(); drawRules();
  }

  const editingOff = () => status?.characterTracking?.limitedBy === "editing_disabled" || status?.capabilities.editing === false;
  const removeButtons = () => [...ruleList.querySelectorAll<HTMLButtonElement>("button[data-remove]")];
  function drawRules() {
    const removable = statusSettled && !editingOff(), drawn = JSON.stringify([rules, rulesFailed, removable, editingOff()]);
    if (drawn !== drawnRules) {
      drawnRules = drawn;
      if (rulesFailed) ruleList.replaceChildren(node("p", "Could not load the phrases."), button("Retry", () => { void retryRules(); }));
      else if (!rules) ruleList.replaceChildren(node("p", "Loading phrases…"));
      else if (!rules.length) ruleList.replaceChildren(node("p", "No phrases yet. Answer “Not a character” in Needs attention to add one."));
      else {
        const list = node("ul", "", "character-settings-rules");
        rules.forEach((phrase, index) => {
          const item = node("li"), remove = button("Remove", () => { void removeRule(phrase, index); });
          remove.dataset.remove = ""; remove.setAttribute("aria-label", `Remove “${phrase}”`);
          item.append(node("span", phrase), ...(removable ? [remove] : [])); list.append(item);
        });
        ruleList.replaceChildren(...(editingOff() ? [node("p", EDITING_OFF_REASON)] : []), list);
      }
    }
    for (const item of removeButtons()) item.disabled = removing;
  }
  async function readRules() {
    const read = ++rulesRead;
    let next: string[] | null = null;
    try { next = (await api.nonCharacterRules.list(campaignId)).rules; } catch { /* Shown with Retry. */ }
    if (read !== rulesRead || !live()) return;
    rules = next; rulesFailed = next === null; drawRules();
  }
  /** Moves focus on from a control that went away, unless the user is somewhere else by now. */
  function refocus(target: HTMLElement) {
    const active = doc.activeElement;
    if (!active || active === doc.body || ruleSection.contains(active)) target.focus();
  }
  async function retryRules() {
    rules = null; rulesFailed = false; drawRules(); ruleHeading.focus();
    await readRules();
    if (live() && rulesFailed) refocus(ruleList.querySelector("button")!);
  }
  async function removeRule(phrase: string, index: number) {
    if (removing) return;
    removing = true; results.rules.textContent = "Removing…"; drawRules();
    let error: unknown = null;
    try {
      const next = await api.nonCharacterRules.remove(campaignId, phrase);
      // This answer is newer than any list read still on its way.
      rulesRead++; rules = next.rules; rulesFailed = false;
    } catch (reason) {
      error = reason ?? new Error("The request failed.");
      if (live()) await readRules();
    }
    removing = false;
    if (!live()) return;
    drawRules();
    const kept = error !== null && (rules === null || rules.includes(phrase));
    results.rules.textContent = kept ? `“${phrase}” was not removed: ${problem(error)}` : `“${phrase}” can be suggested again.`;
    const buttons = removeButtons();
    refocus(rulesFailed ? ruleList.querySelector("button")! : buttons[kept ? Math.max(0, rules!.indexOf(phrase)) : Math.min(index, buttons.length - 1)] ?? ruleHeading);
  }

  async function refresh() {
    if (!live()) return;
    // A running save or removal reads what it needs when it ends.
    if (!pending) {
      // Only a value the host changed since replaces what the server last said.
      const next = cached();
      if (next.characterTracking !== seen.characterTracking) saved.characterTracking = next.characterTracking;
      if (next.characterMatching !== seen.characterMatching) saved.characterMatching = next.characterMatching;
      for (const key of AUTOMATIC) if (next[key] !== seen[key]) saved[key] = next[key];
      const provider = cachedProvider();
      if (provider !== providerSeen) providerSaved = provider;
      providerSeen = provider;
      seen = next; drawSettings(); drawProvider();
    }
    await Promise.all([...(pending ? [] : [readStatus()]), ...(removing ? [] : [readRules()]), readDefault()]);
  }
  /** Back can restore this page as it was left, after the settings changed on the Story page. */
  const restored = (event: Event) => { if ((event as PageTransitionEvent).persisted) void refresh(); };
  doc.defaultView?.addEventListener("pageshow", restored);
  drawSettings(); drawProvider(); drawRules();
  return { refresh, dispose() { disposed = true; doc.defaultView?.removeEventListener("pageshow", restored); host.replaceChildren(); } };
}
