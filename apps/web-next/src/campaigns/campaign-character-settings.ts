import type { TrackingProviderChoice } from "@infinite-quest/client-core";
import { campaignApi, type CampaignSummary } from "../campaign-editor-api.js";
import { mountCharacterSettings, type CharacterSettingsOptions } from "../characters/character-settings-view.js";
import { storyPlayerPath } from "../story-route.js";
import { block, problemText } from "../ui/blocks.js";
import { sectionHeading, type CampaignSettingsContext, type MountedSection } from "./section.js";

export interface CampaignCharacterPorts {
  providers(): Promise<readonly TrackingProviderChoice[]>;
  cast: CharacterSettingsOptions["api"];
}

/** Whether and how the story keeps track of its characters. The characters themselves are edited in the story. */
export function mountCampaignCharacterSettings(context: CampaignSettingsContext, ports: CampaignCharacterPorts): MountedSection {
  const { document, campaign } = context, element = document.createElement("div"), settings = document.createElement("section");
  element.className = "campaign-section-parts";
  settings.className = "campaign-character-settings";
  const link = (label: string, hash: string) => {
    const anchor = document.createElement("a");
    anchor.href = `${storyPlayerPath(campaign.id)}#${hash}`;
    anchor.textContent = label;
    return anchor;
  };
  element.append(sectionHeading(document, "Characters", "How this campaign keeps track of its characters."), settings,
    block(document, "The characters", "Their pages, histories and pictures are in the story's Characters workspace.",
      link("Open Characters", "characters"), link("Open the Starting Character", "characters/starting")));
  const options: CharacterSettingsOptions = {
    campaignId: campaign.id, current: campaign as CampaignSummary & CharacterSettingsOptions["current"], api: ports.cast, isCurrent: context.live,
    // Not tied to the page's signal: leaving it does not cancel a choice that was already made.
    async save(patch) { await campaignApi.saveSettings(campaign.id, "behavior", patch); Object.assign(campaign, patch); }
  }, view = mountCharacterSettings(settings, options);
  void view.refresh();
  // Until the list is there, nothing can be said about the saved provider.
  void ports.providers().then((list) => { options.providers = () => list; if (context.live()) void view.refresh(); }, (error: unknown) => {
    if (context.live()) context.message(`The Tracking provider cannot be shown now. ${problemText(error)}`, true);
  });
  return { element, dispose: () => view.dispose() };
}
