import type { PromptSettingsApi } from "../settings/owner-settings-api.js";
import { mountPromptEditor } from "../settings/prompt-editor.js";
import { sectionHeading, type CampaignSettingsContext, type MountedSection } from "./section.js";

export function mountCampaignPrompts(context: CampaignSettingsContext, ports: PromptSettingsApi, promptKey: string | null): MountedSection {
  const { document, campaign } = context, element = document.createElement("div"), place = document.createElement("div");
  element.className = "campaign-section-parts";
  element.append(sectionHeading(document, "Prompts", "The instructions that go to the models, where this campaign needs its own."), place);
  const editor = mountPromptEditor(place, ports, { campaignId: campaign.id, promptKey, unsaved: context.unsaved });
  return { element, dispose: editor.dispose };
}
