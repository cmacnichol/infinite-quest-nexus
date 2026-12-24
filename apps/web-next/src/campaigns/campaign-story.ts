import { PLAY_MODE_FIELD_LABEL, PLAY_MODE_LOCKED_NOTE, PLAY_MODE_NOTE, playModeOptions } from "@infinite-quest/client-core";
import type { StoryMemoryApi } from "@infinite-quest/client-web";
import type { CampaignTurnControlStyle, StoryMemoryLevel, StoryMemorySettings } from "@infinite-quest/contracts";
import { CampaignEditorApiError, campaignApi, loadCampaign } from "../campaign-editor-api.js";
import { createCheckbox, createSelect, setSelectOptions } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { createSettingsForm } from "../ui/settings-form.js";
import { auxiliaryModelChoices, providerChoices, type ProviderChoice } from "./provider-choices.js";
import { sectionHeading, type CampaignSettingsContext } from "./section.js";

export interface CampaignStoryPorts {
  providers(): Promise<readonly ProviderChoice[]>;
  memory: Pick<StoryMemoryApi, "get" | "update">;
}

const LENGTHS = [["brief", "Brief"], ["standard", "Standard"], ["long", "Long"], ["extended", "Extended"]] as const;
const CONTEXT_SIZES = [[32_000, "32k"], [64_000, "64k"], [128_000, "128k"], [256_000, "256k"], [1_000_000, "1m"], [2_000_000, "2m"], [4_000_000, "4m"]] as const;
const auxiliaryHelp = (meaning: string) => `Does all supporting work of this campaign, such as Flesh out. ${meaning} Character tracking uses it too, unless Tracking provider in the character settings says otherwise.`;
const AUXILIARY_UNAVAILABLE = "The saved profile is unavailable. The story model does the supporting work of this campaign until you turn the profile on or choose another one.";
const MEMORY_LEVELS = [["off", "Off"], ["standard", "Standard"], ["enhanced", "Enhanced"], ["max", "Max"]] as const;

const isLocked = (error: unknown): boolean => error instanceof CampaignEditorApiError && error.status === 409
  && typeof error.details === "object" && error.details !== null && (error.details as { code?: unknown }).code === "play_mode_locked";

/** How the next turns are written: the play mode, the length, the provider and how much of the story it reads. */
async function storyForm(context: CampaignSettingsContext, ports: CampaignStoryPorts): Promise<HTMLElement> {
  const { document, campaign, signal } = context;
  const readState = () => campaignApi.get<{ revision: number }>(campaign.id, "/state", signal).then((value) => Number.isSafeInteger(value.revision) && value.revision >= 0 ? value : null, () => null);
  const [firstState, providers] = await Promise.all([readState(), ports.providers().catch(() => null)]);
  let state = firstState;
  const style = (): CampaignTurnControlStyle => campaign.turnControlStyle === "flexible_scene" || campaign.turnControlStyle === "action_only" ? campaign.turnControlStyle : "flexible_action";

  const mode = createSelect(document, PLAY_MODE_FIELD_LABEL, [], "");
  mode.dataset.setting = "play-mode";
  const showMode = () => {
    const options = playModeOptions({ current: style(), activeTurnNumber: campaign.activeTurnNumber, includeActionOnly: true });
    setSelectOptions(mode, options, style());
    mode.toggleAttribute("data-locked", options.some((option) => option.disabled));
    mode.setAttribute("hint", !state ? "Play Mode cannot be changed now, because the campaign's state could not be read. Reload the page to try again."
      : [PLAY_MODE_NOTE, ...(mode.hasAttribute("data-locked") ? [PLAY_MODE_LOCKED_NOTE] : [])].join(" "));
    mode.disabled = !state;
  };
  showMode();

  const length = createSelect(document, "Response length", LENGTHS.map(([value, label]) => ({ value, label })), campaign.storyLengthProfile);
  length.dataset.setting = "response-length";
  const budget = createSelect(document, "Story context", [], "", "How much of the story each turn is written with, in tokens. The provider's own limit still applies.");
  budget.dataset.setting = "story-context";
  const showBudget = () => {
    const chosen = campaign.storyContextBudgetTokens, sizes = CONTEXT_SIZES.map(([value, label]) => ({ value: String(value), label: label as string }));
    if (!sizes.some((size) => size.value === String(chosen))) sizes.unshift({ value: String(chosen), label: chosen.toLocaleString() });
    setSelectOptions(budget, sizes, String(chosen));
  };
  showBudget();
  const provider = createSelect(document, "Text provider", providers ? providerChoices(providers, "text", campaign.textProviderProfileId, "Use my default provider") : [{ value: campaign.textProviderProfileId ?? "", label: "Saved provider" }],
    campaign.textProviderProfileId ?? "", providers ? "Writes this campaign's story." : "The providers could not be loaded. Reload the page to choose another one.");
  provider.dataset.setting = "text-provider";
  provider.disabled = !providers;
  const auxiliary = createSelect(document, "Auxiliary model", [], "");
  auxiliary.dataset.setting = "auxiliary-model";
  auxiliary.disabled = !providers;
  const savedAuxiliary = () => campaign.auxiliaryModelChoice ?? "default";
  const showAuxiliary = (chosen = savedAuxiliary()) => {
    const choices = providers && auxiliaryModelChoices(providers, savedAuxiliary());
    setSelectOptions(auxiliary, choices?.options ?? [{ value: savedAuxiliary(), label: "Saved choice" }], chosen);
    auxiliary.setAttribute("hint", !choices ? "The providers could not be loaded. Reload the page to choose another one."
      : choices.unavailable ? AUXILIARY_UNAVAILABLE : auxiliaryHelp(choices.meaning));
  };
  showAuxiliary();

  const form = createSettingsForm(document, {
    title: "Story behavior",
    copy: "These settings apply to turns from now on.",
    submit: "Save story behavior",
    content: [mode, length, budget, provider, ...(campaign.auxiliaryModelChoice === undefined ? [] : [auxiliary])],
    read: () => ({ style: mode.value ?? "", length: length.value ?? "", budget: budget.value ?? "", provider: provider.value ?? "", auxiliary: auxiliary.value ?? "" }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      const textProviderProfileId = values.provider || null, storyContextBudgetTokens = Number(values.budget);
      const changes = {
        ...(values.style !== style() ? { turnControlStyle: values.style } : {}),
        ...(values.length !== campaign.storyLengthProfile ? { storyLengthProfile: values.length } : {}),
        ...(storyContextBudgetTokens !== campaign.storyContextBudgetTokens ? { storyContextBudgetTokens } : {}),
        ...(textProviderProfileId !== campaign.textProviderProfileId ? { textProviderProfileId } : {}),
        ...(values.auxiliary && values.auxiliary !== savedAuxiliary() ? { auxiliaryModelChoice: values.auxiliary } : {})
      };
      try {
        // The server refuses a new play mode when the story went on in the meantime.
        await campaignApi.saveSettings(campaign.id, "behavior", changes.turnControlStyle && state
          ? { ...changes, expectedTurnControlStyle: campaign.turnControlStyle, expectedActiveTurnNumber: campaign.activeTurnNumber, expectedStateRevision: state.revision } : changes, signal);
      } catch (error) {
        if (!isLocked(error)) throw error;
        // The story went on somewhere else, where these settings may have changed too. What was chosen here stays.
        const [current, currentState] = await Promise.all([loadCampaign(campaign.id, signal), readState()]);
        Object.assign(campaign, current);
        state = currentState;
        form.settle("style", showMode);
        form.inherit("length", () => { length.value = campaign.storyLengthProfile; });
        form.inherit("budget", showBudget);
        form.inherit("provider", () => { provider.value = campaign.textProviderProfileId ?? ""; });
        form.inherit("auxiliary", showAuxiliary);
        throw new Error(PLAY_MODE_LOCKED_NOTE);
      }
      Object.assign(campaign, changes);
      showAuxiliary(auxiliary.value ?? undefined);
      return "Story behavior saved.";
    }
  });
  return form.element;
}

const reviewHint = (settings: StoryMemorySettings): string => settings.reviewMode === "off"
  ? "Optional, and only with Max memory. The structure and safety of each turn are always checked."
  : "Each new draft is checked before it is accepted. That adds a model request and may pause a turn for your decision.";

/** How much of the earlier story the next turns are written with. */
async function memoryForm(context: CampaignSettingsContext, memory: CampaignStoryPorts["memory"]): Promise<HTMLElement> {
  const { document, campaign, signal } = context;
  let settings = await memory.get(campaign.id, signal);
  const options = () => MEMORY_LEVELS.map(([value, label]) => ({ value, label, disabled: !settings.availableLevels.includes(value) }));
  const level = createSelect(document, "Memory level", options(), settings.level, "A higher level brings back more of the earlier story. This server decides which levels there are.");
  level.dataset.setting = "memory-level";
  const review = createCheckbox(document, "Check continuity before a turn is accepted", settings.reviewMode !== "off", reviewHint(settings));
  review.dataset.setting = "continuity-review";
  review.disabled = level.value !== "max";
  level.addEventListener("change", () => {
    review.disabled = level.value !== "max";
    if (review.disabled) review.checked = false;
  });
  return createSettingsForm(document, {
    title: "Campaign memory",
    copy: "This applies to newly queued turns. A turn that is already being written keeps the memory it started with.",
    submit: "Save campaign memory",
    content: [level, review],
    read: () => ({ level: level.value ?? settings.level, review: review.checked }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      const next = settings.availableLevels.find((value) => value === values.level) satisfies StoryMemoryLevel | undefined;
      if (!next) throw new Error("This memory level is unavailable.");
      settings = await memory.update(campaign.id, { level: next, continuityReviewEnabled: next === "max" && values.review }, signal);
      review.setAttribute("hint", reviewHint(settings));
      setSelectOptions(level, options(), level.value ?? settings.level);
      return "Campaign memory saved.";
    }
  }).element;
}

export function renderCampaignStory(context: CampaignSettingsContext, ports: CampaignStoryPorts): DocumentFragment {
  const { document } = context, fragment = document.createDocumentFragment();
  fragment.append(
    sectionHeading(document, "Story", "How the next turns of this campaign are written."),
    loadPart(document, { id: "behavior", name: "the story behavior", live: context.live, load: () => storyForm(context, ports) }),
    loadPart(document, { id: "memory", name: "the campaign memory", live: context.live, load: () => memoryForm(context, ports.memory) })
  );
  return fragment;
}
