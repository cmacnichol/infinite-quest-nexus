import { campaignApi } from "../campaign-editor-api.js";
import { createField } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { createSettingsForm } from "../ui/settings-form.js";
import { renderCampaignCosts, type CampaignCostSummary } from "./campaign-costs.js";
import { sectionHeading, type CampaignSettingsContext } from "./section.js";

/** `renamed` shows the new title in the page's own heading. */
export function renderCampaignOverview(context: CampaignSettingsContext, renamed: () => void): DocumentFragment {
  const { document, campaign, signal } = context, fragment = document.createDocumentFragment();
  const title = createField(document, "Campaign title", { value: campaign.title, maxLength: 200, required: true });
  title.classList.add("settings-form-wide");
  const name = createSettingsForm(document, {
    title: "Title",
    submit: "Save title",
    content: [title],
    read: () => ({ title: title.value.trim() }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      if (!values.title) throw new Error("Enter a title.");
      await campaignApi.saveSettings(campaign.id, "behavior", values, signal);
      Object.assign(campaign, values);
      if (context.live()) renamed();
      return "Title saved.";
    }
  });
  const costs = document.createElement("section"), heading = document.createElement("h3");
  costs.className = "action-block";
  heading.textContent = "Reported costs";
  // Costs come after the page: they add up every turn and must not hold up the title.
  costs.append(heading, loadPart(document, {
    name: "the reported costs", live: context.live,
    load: async () => renderCampaignCosts(document, await campaignApi.get<CampaignCostSummary>(campaign.id, "/cost-summary", signal))
  }));
  fragment.append(sectionHeading(document, "Overview", "The campaign's title and what it has cost so far."), name.element, costs);
  return fragment;
}
