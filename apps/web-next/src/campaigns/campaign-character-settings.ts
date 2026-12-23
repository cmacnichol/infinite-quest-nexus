import type { TrackingProviderChoice } from "@infinite-quest/client-core";
import { campaignApi, type CampaignSummary } from "../campaign-editor-api.js";
import { mountCharacterSettings, type CharacterSettingsOptions } from "../characters/character-settings-view.js";
import { storyPlayerPath } from "../story-route.js";
import { block } from "../ui/blocks.js";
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
  let providers: readonly TrackingProviderChoice[] = [];
  const view = mountCharacterSettings(settings, {
    campaignId: campaign.id, current: campaign as CampaignSummary & CharacterSettingsOptions["current"], api: ports.cast, isCurrent: context.live, providers: () => providers,
    // Not tied to the page's signal: leaving it does not cancel a choice that was already made.
    async save(patch) { await campaignApi.saveSettings(campaign.id, "behavior", patch); Object.assign(campaign, patch); }
  });
  void view.refresh();
  void ports.providers().then((list) => { providers = list; if (context.live()) void view.refresh(); }, () => undefined);
  return { element, dispose: () => view.dispose() };
}
