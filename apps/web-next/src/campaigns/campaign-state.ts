import type { CampaignRuntimeStateResponse, CampaignSyncStatus } from "@infinite-quest/contracts";
import { campaignApi, loadCampaign } from "../campaign-editor-api.js";
import { sectionHeading, type CampaignSettingsContext, type MountedSection } from "./section.js";
import { mountStateEditor } from "./state-editor.js";

/** What the story remembers now, for the next turn. */
export function mountCampaignState(context: CampaignSettingsContext): MountedSection {
  const { document, campaign, signal } = context, element = document.createElement("div"), form = document.createElement("section"), actions = document.createElement("div"), status = document.createElement("p");
  let generating = false;
  const load = async () => {
    const [state, sync] = await Promise.all([
      campaignApi.get<CampaignRuntimeStateResponse>(campaign.id, "/state", signal), campaignApi.get<CampaignSyncStatus>(campaign.id, "/sync-status", signal)
    ]);
    generating = Boolean(sync.pendingGeneration || sync.generationRecovery);
    return state;
  };
  element.className = "campaign-section-parts";
  form.className = "settings-form";
  form.dataset.stateEditor = "";
  actions.className = "settings-form-actions";
  status.setAttribute("role", "status");
  const editor = mountStateEditor(document, {
    idPrefix: "campaign-current-state",
    load,
    async reload() {
      Object.assign(campaign, await loadCampaign(campaign.id, signal));
      return load();
    },
    async save(request) {
      const saved = await campaignApi.patch<CampaignRuntimeStateResponse>(campaign.id, "/state", request);
      return context.live() ? saved : null;
    },
    generating: () => generating,
    turnControlStyle: () => campaign.turnControlStyle,
    say: (text) => { if (status.textContent !== text) status.textContent = text; },
    onChange: (changed) => context.unsaved(form, changed),
    onSaved: () => context.message("Current campaign state saved.")
  });
  actions.append(editor.save, editor.reload, status);
  form.append(editor.element, actions);
  element.append(sectionHeading(document, "Current state", "What the story remembers for the next turn. Earlier turns keep the state they had; History shows it."), form);
  return { element, dispose: editor.dispose };
}
