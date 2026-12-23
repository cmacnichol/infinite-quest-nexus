import { createCampaignCastApi, createStoryMemoryApi } from "@infinite-quest/client-web";
import { mountAppShell } from "./app-shell-lifecycle";
import { loadCampaign, loadCampaigns, type CampaignSummary } from "./campaign-editor-api";
import { CAMPAIGN_SECTIONS, CAMPAIGN_SECTION_LABELS, campaignEditorPath, type CampaignRoute, type CampaignSection } from "./campaign-editor-model";
import { mountCampaignCharacterSettings } from "./campaigns/campaign-character-settings";
import { renderCampaignChronicle } from "./campaigns/campaign-chronicle";
import { renderCampaignData } from "./campaigns/campaign-data";
import { mountCampaignHistory } from "./campaigns/campaign-history";
import { renderCampaignIllustrations } from "./campaigns/campaign-illustrations";
import { campaignListMarkup, mountCampaignList } from "./campaigns/campaign-list";
import { renderCampaignOverview } from "./campaigns/campaign-overview";
import { mountCampaignPrompts } from "./campaigns/campaign-prompts";
import { mountCampaignState } from "./campaigns/campaign-state";
import { renderCampaignStory } from "./campaigns/campaign-story";
import { loadCampaignWorld } from "./campaigns/campaign-world";
import type { CampaignSettingsContext, MountedSection } from "./campaigns/section";
import { leaveFor } from "./navigation/leave";
import { returnsToStory, safeReturnTo } from "./navigation/return-to";
import { createOwnerSettingsApis } from "./settings/owner-settings-api";
import { storyPlayerPath } from "./story-route";
import { problemText } from "./ui/blocks";
import { trackUnsaved } from "./ui/unsaved";
import type { MountedPage } from "./world-library-page";
import "./ui/section-layout.css";
import "./campaigns/campaigns.css";
import "./campaigns/campaign-page.css";

const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}" /></svg>`;
const ICONS: Record<CampaignSection, string> = {
  overview: icon("M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"),
  story: icon("M4 5a3 3 0 0 1 3-2h5v17H7a3 3 0 0 0-3 2Zm16 0a3 3 0 0 0-3-2h-5v17h5a3 3 0 0 1 3 2Z"),
  characters: icon("M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM5 20a7 7 0 0 1 14 0"),
  state: icon("m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12 4 7.5M12 12v9"),
  history: icon("M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5M12 7v5l3 2"),
  chronicle: icon("M6 3h12v18H6zM9 8h6M9 12h6M9 16h3"),
  illustrations: icon("M4 5h16v14H4zM7 15l3-3 3 3 2-2 3 3M16 9h.01"),
  prompts: icon("M4 5h16v11H9l-5 4zM8 9h8M8 12h5"),
  "world-transfer": icon("M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 0c2.4 2.5 3.5 5.5 3.5 9S14.4 18.5 12 21m0-18C9.6 5.5 8.5 8.5 8.5 12s1.1 6.5 3.5 9M3 12h18"),
  data: icon("M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3Zm0 0v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6")
};

const frame = `<main id="main-content" data-page="campaign-editor"><header class="campaign-header"><a class="campaign-back">${icon("m15 18-6-6 6-6")}<span>Back to campaigns</span></a><div class="campaign-identity"><h1>Campaign</h1><p></p></div><a class="campaign-enter-story"></a></header><div class="section-layout"><nav class="section-nav" aria-label="Campaign sections">${CAMPAIGN_SECTIONS.map((section) => `<a data-section="${section}">${ICONS[section]}<span>${CAMPAIGN_SECTION_LABELS[section]}</span></a>`).join("")}</nav><section class="campaign-leaf"><p id="campaign-message" class="campaign-message" role="status"></p><div id="campaign-section" aria-busy="true"><p>Loading the campaign…</p></div></section></div></main>`;

/** `/app/campaigns` lists the campaigns. `/app/campaigns/<id>/<section>` is the one place for everything about one of them. */
export function mountCampaignEditorPage(root: HTMLElement, route: CampaignRoute): MountedPage {
  const { campaignId } = route;
  const document = root.ownerDocument, view = document.defaultView;
  const shell = mountAppShell(root, campaignId ? frame : campaignListMarkup, "campaigns");
  const page = new AbortController(), unsaved = trackUnsaved(view);
  let shown: AbortController | null = null, section: MountedSection | null = null, disposed = false;
  const find = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const returnTo = safeReturnTo(new URLSearchParams(view?.location?.search ?? "").get("returnTo"));
  const query = returnTo ? `?${new URLSearchParams({ returnTo })}` : "";

  const message = (text: string, error = false) => {
    const line = find("#campaign-message");
    line.textContent = text;
    line.dataset.state = error ? "error" : "success";
  };
  const showIdentity = (campaign: CampaignSummary) => {
    find("main").dataset.section = route.section;
    find(".campaign-identity h1").textContent = campaign.title;
    find(".campaign-identity p").textContent = [`${campaign.worldTitle} v${campaign.worldVersionNumber}`, `Turn ${campaign.activeTurnNumber}`, ...(campaign.status === "archived" ? ["Archived"] : [])].join(" · ");
  };
  const showLinks = (id: string) => {
    const enter = find<HTMLAnchorElement>(".campaign-enter-story"), back = find<HTMLAnchorElement>(".campaign-back"), toStory = returnsToStory(returnTo);
    enter.href = toStory ? returnTo : storyPlayerPath(id);
    enter.textContent = toStory ? "Return to story" : "Enter story";
    back.href = returnTo && !toStory ? returnTo : campaignEditorPath();
    for (const link of root.querySelectorAll<HTMLAnchorElement>(".section-nav a")) {
      const name = link.dataset.section as CampaignSection;
      link.href = campaignEditorPath(id, name) + query;
      if (name === route.section) link.setAttribute("aria-current", "page");
    }
    // On a narrow screen the sections are in one row that scrolls.
    root.querySelector<HTMLElement>(".section-nav a[aria-current]")?.scrollIntoView?.({ block: "nearest", inline: "center" });
  };

  function sectionOf(context: CampaignSettingsContext): Node | MountedSection {
    const { signal } = context, owner = createOwnerSettingsApis();
    let reading: ReturnType<typeof readProviders> | null = null;
    const readProviders = () => owner.providers.list(signal).then((response) => response.providers);
    /** All parts of a section share one list. A list that could not be read is asked for again. */
    const providers = () => reading ??= readProviders().catch((error: unknown) => { reading = null; throw error; });
    const models = (kind: "image" | "embedding") => (providerId: string) => owner.providers.campaignModels(providerId, kind, signal);
    switch (route.section) {
      case "overview": return renderCampaignOverview(context, () => showIdentity(context.campaign));
      case "story": return renderCampaignStory(context, { providers, memory: createStoryMemoryApi() });
      case "characters": return mountCampaignCharacterSettings(context, { providers, cast: createCampaignCastApi() });
      case "state": return mountCampaignState(context);
      case "history": return mountCampaignHistory(context);
      case "chronicle": return renderCampaignChronicle(context, { providers, models: models("embedding"), wait: pause });
      case "illustrations": return renderCampaignIllustrations(context, { providers, models: models("image") });
      case "prompts": return mountCampaignPrompts(context, owner.prompts, new URLSearchParams(view?.location?.search ?? "").get("prompt"));
      case "world-transfer": return loadCampaignWorld(context);
      case "data": return renderCampaignData(context);
    }
  }
  async function show(id: string, notice = ""): Promise<void> {
    const campaign = await loadCampaign(id, page.signal);
    if (disposed) return;
    const target = find("#campaign-section"), drawn = new AbortController();
    shown?.abort();
    section?.dispose();
    section = null;
    shown = drawn;
    unsaved.clear();
    showIdentity(campaign);
    message(notice);
    const content = sectionOf({
      document, campaign, message, signal: drawn.signal,
      live: () => !drawn.signal.aborted,
      go: (path) => { unsaved.clear(); leaveFor(document, path); },
      unsaved: unsaved.mark,
      // The section is drawn again, and with it goes the control that had the focus.
      refresh: (text) => show(id, text).then(() => {
        const heading = root.querySelector<HTMLElement>(".campaign-section-heading h2");
        if (disposed || !heading) return;
        heading.tabIndex = -1;
        heading.focus();
      }).catch((error: unknown) => { if (!disposed) message(problemText(error), true); }),
      path: (name) => campaignEditorPath(id, name) + query
    });
    if ("dispose" in content) section = content;
    target.replaceChildren("dispose" in content ? content.element : content);
    target.setAttribute("aria-busy", "false");
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    page.abort();
    shown?.abort();
    section?.dispose();
    unsaved.dispose();
    shell.dispose();
    view?.removeEventListener("app-identity-changed", dispose);
  }
  // The header empties the page and loads it again for the other account. What was typed is given up.
  view?.addEventListener("app-identity-changed", dispose);

  if (campaignId) showLinks(campaignId);
  (campaignId ? show(campaignId) : mountCampaignList(root, page.signal, loadCampaigns)).catch((error: unknown) => {
    if (disposed) return;
    const failure = document.createElement("section"), heading = document.createElement("h2"), text = document.createElement("p"), again = document.createElement("a");
    failure.className = "campaign-failure";
    heading.textContent = campaignId ? "This campaign could not be loaded" : "The campaigns could not be loaded";
    text.textContent = problemText(error);
    again.href = campaignEditorPath(campaignId ?? undefined, route.section) + query;
    again.textContent = "Try again";
    failure.append(heading, text, again);
    const place = find(campaignId ? "#campaign-section" : "#campaign-index");
    place.replaceChildren(failure);
    place.setAttribute("aria-busy", "false");
  });
  return { dispose };
}

/** A second between two looks at a job. It ends early when the page is left. */
const pause = (signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(new DOMException("The page was left.", "AbortError")); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, 1000);
  signal.addEventListener("abort", stop, { once: true });
});
