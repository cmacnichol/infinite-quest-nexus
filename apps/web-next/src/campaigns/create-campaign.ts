import {
  CHARACTER_TRACKING_FIELD_LABEL, PLAY_MODE_FIELD_LABEL, PLAY_MODE_NOTE, buildCampaignCreateRequest, castNarratorNotice, createCampaignCreationDraft,
  playModeOptions, trackingSettingView, type CampaignCreationDraft, type CampaignCreationWorld
} from "@infinite-quest/client-core";
import { createCampaignCastApi, createNexusApiClient, createNoopSessionPort, type NexusApiClient } from "@infinite-quest/client-web";
import type { CastNarratorState } from "@infinite-quest/contracts";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { leaveFor } from "../navigation/leave.js";
import { storyPlayerPath } from "../story-route.js";
import { loadUserProfile } from "../user-profile-api.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createField, createSelect, holdControls, setFieldError, setSelectOptions } from "../ui/controls.js";
import { mountDialog } from "../ui/dialog.js";
import { mountStartingCast } from "./starting-cast.js";
import "./create-campaign.css";

/** A published world version that a campaign can start from. */
export interface CampaignWorldVersion {
  readonly worldId: string;
  readonly worldTitle: string;
  readonly worldVersionId: string;
  readonly versionNumber: number;
}

export interface CreateCampaignPorts {
  readonly playableCharacters: NexusApiClient["worlds"]["playableCharacters"];
  readonly create: NexusApiClient["campaigns"]["create"];
  /** What this installation can do with the characters of a campaign. */
  capabilities(signal: AbortSignal): Promise<Readonly<{ castPresets: boolean; castContext: boolean }>>;
  defaultPlayMode(signal: AbortSignal): Promise<unknown>;
  narratorState(campaignId: string): Promise<CastNarratorState | undefined>;
  go(path: string): void;
}

export function createCampaignPorts(document: Document): CreateCampaignPorts {
  const api = createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() });
  return {
    playableCharacters: api.worlds.playableCharacters,
    create: api.campaigns.create,
    async capabilities(signal) {
      const { castPresets, castContext } = (await api.meta.get(signal)).capabilities;
      return { castPresets, castContext };
    },
    defaultPlayMode: async (signal) => (await loadUserProfile(signal)).settings.defaultTurnControlStyle,
    narratorState: async (campaignId) => (await createCampaignCastApi().workspaceStatus(campaignId)).narratorState,
    go: (path) => leaveFor(document, path)
  };
}

const problem = (error: unknown) => error instanceof Error && error.message ? error.message : "The request failed. Try again.";

/**
 * Creates a campaign from a published world version. With one version the dialog names it; with several the player chooses.
 * It then opens the story or the campaign's page.
 */
export function openCreateCampaign(document: Document, versions: readonly CampaignWorldVersion[], opener?: HTMLElement | null, ports: CreateCampaignPorts = createCampaignPorts(document)): void {
  const controller = new AbortController();
  let draft: CampaignCreationDraft | null = null, touched = false, submitting = false, createdId = "", read = 0, castPresets = true;

  const leave = (): void => { touched = false; dialog.close(); };
  const dialog = mountDialog(document, {
    label: "New campaign",
    mayClose() {
      if (submitting) return false;
      if (!touched || createdId) return true;
      void confirmAction(document, { title: "Discard this campaign?", message: "The campaign has not been created. Its title and choices will be lost.", confirm: "Discard", kind: "danger" })
        .then((discard) => { if (discard) leave(); });
      return false;
    },
    onClose: () => { controller.abort(); dialog.dispose(); }
  });
  dialog.element.classList.add("create-campaign");

  const form = document.createElement("form");
  form.id = "create-campaign-form";
  form.noValidate = true;
  const only = versions.length === 1 ? versions[0]! : null;
  const world = createSelect(document, "World", [{ value: "", label: "Choose a world", disabled: true },
    ...versions.map((version) => ({ value: version.worldVersionId, label: `${version.worldTitle} · Version ${version.versionNumber}` }))], only?.worldVersionId ?? "");
  world.dataset.campaignField = "world";
  const pinned = document.createElement("p");
  pinned.className = "create-campaign-world";
  if (only) pinned.textContent = `${only.worldTitle} · Version ${only.versionNumber}`;
  const title = createField(document, "Campaign title", { maxLength: 200, required: true });
  title.dataset.campaignField = "title";
  const character = createSelect(document, "Player character", [], "");
  character.dataset.campaignField = "character";
  character.disabled = true;
  const cast = mountStartingCast(document, () => { touched = true; });
  const retry = createButton(document, "Load characters again", { onClick: () => void loadCharacters() });
  retry.hidden = true;
  const more = document.createElement("details"), moreSummary = document.createElement("summary"), moreFields = document.createElement("div");
  more.className = "create-campaign-more";
  moreSummary.textContent = "Play mode and character tracking";
  const playMode = createSelect(document, PLAY_MODE_FIELD_LABEL, playModeOptions({ current: null, activeTurnNumber: 0, includeActionOnly: true }).map(({ value, label }) => ({ value, label })), "flexible_action", PLAY_MODE_NOTE);
  playMode.dataset.campaignField = "play-mode";
  const trackingView = trackingSettingView(undefined, "track_and_use");
  const tracking = createSelect(document, CHARACTER_TRACKING_FIELD_LABEL, trackingView.options, "track_and_use", trackingView.help);
  tracking.dataset.campaignField = "tracking";
  moreFields.append(playMode, tracking);
  more.append(moreSummary, moreFields);
  const status = document.createElement("p");
  status.className = "create-campaign-status";
  status.setAttribute("role", "status");
  form.append(only ? pinned : world, title, character, retry, cast.element, more, status);
  dialog.body.append(form);

  const cancel = createButton(document, "Cancel", { onClick: () => dialog.element.querySelector<HTMLElement>(".app-dialog__close")!.click() });
  const create = createButton(document, "Create only", { onClick: () => void submit(false) });
  const start = createButton(document, "Create and start", { kind: "primary", onClick: () => void submit(true) });
  create.dataset.campaignAction = "create";
  start.dataset.campaignAction = "start";
  dialog.footer.append(cancel, create, start);

  // A cast that this installation may not support is not offered.
  const installation = ports.capabilities(controller.signal).then((available) => { castPresets = available.castPresets; cast.setContextAvailable(available.castContext); }, () => { castPresets = false; });
  const say = (text: string, error = false) => { status.textContent = text; status.dataset.state = error ? "error" : "info"; };
  const version = () => versions.find((candidate) => candidate.worldVersionId === world.value) ?? only;
  const refresh = () => { create.disabled = start.disabled = submitting || Boolean(createdId) || !draft; };

  function showPlayMode(value: unknown): void {
    playMode.value = value === "flexible_scene" || value === "action_only" ? value : "flexible_action";
  }

  async function loadCharacters(): Promise<void> {
    const chosen = version(), current = ++read;
    draft = null;
    retry.hidden = true;
    character.disabled = true;
    setFieldError(character, "");
    refresh();
    if (!chosen) {
      setSelectOptions(character, [{ value: "", label: "Choose a world first", disabled: true }], "");
      cast.setUnavailable("Choose a world to see its characters.");
      return;
    }
    setSelectOptions(character, [{ value: "", label: "Loading characters…", disabled: true }], "");
    cast.setUnavailable("Loading characters…");
    try {
      const [result] = await Promise.all([ports.playableCharacters(chosen.worldVersionId, controller.signal), installation]);
      if (current !== read || controller.signal.aborted) return;
      const { characters } = result;
      if (!result.readiness.ready || !characters.length) {
        const reason = result.readiness.issues[0]?.message || "Publish a version of this world with a playable character first.";
        setSelectOptions(character, [{ value: "", label: "No character available", disabled: true }], "");
        setFieldError(character, reason);
        cast.setUnavailable("This world version cannot start a campaign yet.");
        return;
      }
      const source: CampaignCreationWorld = { id: chosen.worldId, worldVersionId: chosen.worldVersionId, title: chosen.worldTitle, playableCharacters: characters };
      draft = createCampaignCreationDraft({ world: source });
      const first = characters.length === 1 ? characters[0]!.id : "";
      setSelectOptions(character, [...(first ? [] : [{ value: "", label: "Choose a character", disabled: true }]), ...characters.map(({ id, name }) => ({ value: id, label: name }))], first);
      character.disabled = false;
      if (castPresets) cast.load(chosen.worldVersionId, result.startingCastCandidates, first);
      else cast.setUnavailable("A starting cast is not available on this installation.");
      refresh();
    } catch (error) {
      if (current !== read || controller.signal.aborted) return;
      setSelectOptions(character, [{ value: "", label: "Characters unavailable", disabled: true }], "");
      setFieldError(character, problem(error));
      cast.setUnavailable("The characters could not be loaded.");
      retry.hidden = false;
    }
  }

  function check(): boolean {
    setFieldError(title, title.value.trim() ? "" : "Give the campaign a title.");
    setFieldError(character, character.value ? "" : "Choose who the player is.");
    const wrong = title.hasAttribute("aria-invalid") ? title : character.hasAttribute("aria-invalid") ? character : null;
    wrong?.focus();
    return wrong === null;
  }

  async function submit(startAfterCreate: boolean): Promise<void> {
    if (submitting || createdId || !draft || !check()) return;
    let request;
    try {
      request = buildCampaignCreateRequest({
        ...draft, title: title.value.trim(), selectedCharacterId: character.value, startingCast: cast.selection(),
        turnControlStyle: playMode.value as CampaignCreationDraft["turnControlStyle"], characterTracking: tracking.value as CampaignCreationDraft["characterTracking"], startAfterCreate
      });
    } catch (error) { say(problem(error), true); return; }
    submitting = true;
    const release = holdControls(dialog.element);
    say("Creating campaign…");
    try {
      const campaign = await ports.create(request);
      createdId = campaign.id;
      const skipped = campaign.skippedStartingCast ?? [];
      if (!skipped.length) {
        ports.go(startAfterCreate ? storyPlayerPath(campaign.id) : campaignEditorPath(campaign.id));
        return;
      }
      release();
      await showSkipped(campaign.id, skipped, (request.startingCast ?? []).length > skipped.filter((item) => item.reason === "invalid_name").length);
    } catch (error) {
      release();
      say(problem(error), true);
    } finally {
      submitting = false;
      refresh();
    }
  }

  /** The campaign exists, but not every chosen character is in it. The player reads that before going on. */
  async function showSkipped(campaignId: string, skipped: readonly { name: string; aliases: string[]; reason: string }[], seeded: boolean): Promise<void> {
    const messages = skipped.map((item) => item.reason === "invalid_name"
      ? `${item.name} was left out because the name cannot be used.` : `${item.name} is in the campaign without these aliases: ${item.aliases.join(", ")}.`);
    let notice: ReturnType<typeof castNarratorNotice> = null;
    if (seeded) {
      notice = await ports.narratorState(campaignId).then((state) => castNarratorNotice(state, campaignId))
        .catch(() => ({ text: "It could not be checked whether the characters reach the narrator.", href: `/app/settings?section=campaign&campaignId=${encodeURIComponent(campaignId)}`, label: "Campaign settings" }));
      if (notice) messages.push(notice.text);
    }
    form.replaceChildren(status);
    say(`The campaign was created. ${messages.join(" ")}`);
    if (notice?.href) {
      const link = document.createElement("a");
      link.href = notice.href;
      link.textContent = notice.label;
      form.append(link);
    }
    const story = createButton(document, "Open story", { kind: "primary", onClick: () => ports.go(storyPlayerPath(campaignId)) });
    dialog.footer.replaceChildren(createButton(document, "Open campaign", { onClick: () => ports.go(campaignEditorPath(campaignId)) }), story);
    story.focus();
  }

  form.addEventListener("submit", (event) => event.preventDefault());
  // The buttons are in the footer of the dialog, so Enter reaches none of them by itself.
  title.addEventListener("keydown", (event) => { const { key, isComposing } = event as KeyboardEvent; if (key === "Enter" && !isComposing) { event.preventDefault(); void submit(true); } });
  title.addEventListener("input", () => { touched = true; if (title.value.trim()) setFieldError(title, ""); });
  world.addEventListener("change", () => { touched = true; void loadCharacters(); });
  character.addEventListener("change", () => { touched = true; setFieldError(character, ""); cast.setMainCharacter(character.value ?? ""); });
  let playModeChosen = false;
  playMode.addEventListener("change", () => { touched = playModeChosen = true; });
  tracking.addEventListener("change", () => { touched = true; });

  document.body.append(dialog.element);
  dialog.open(opener);
  (only ? title : world).focus();
  refresh();
  // A default that cannot be read leaves the ordinary play mode.
  void ports.defaultPlayMode(controller.signal).then((value) => { if (!playModeChosen) showPlayMode(value); }, () => undefined);
  void loadCharacters();
}
