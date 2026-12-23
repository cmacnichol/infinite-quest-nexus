import { filterSortCampaigns, type CampaignCollectionOptions } from "@infinite-quest/client-core";
import { createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import type { WorldSummary } from "@infinite-quest/contracts";
import type { CampaignSummary } from "../campaign-editor-api.js";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { createButton, createField, createSelect } from "../ui/controls.js";
import { openCreateCampaign, type CampaignWorldVersion } from "./create-campaign.js";

export const campaignListMarkup = `<main id="main-content" data-page="campaign-library" class="campaign-library-page"><header class="campaign-library-heading"><div><h1>Campaigns</h1><p>Resume, inspect, or configure every durable adventure.</p></div></header><div class="campaign-library-tools"></div><p id="campaign-list-message" role="status"></p><section id="campaign-index" class="campaign-index" aria-live="polite"><p>Loading campaigns…</p></section></main>`;

export interface CampaignListPorts {
  campaigns(signal: AbortSignal): Promise<readonly CampaignSummary[]>;
  worlds(signal: AbortSignal): Promise<readonly WorldSummary[]>;
  create: typeof openCreateCampaign;
}

const listWorlds = async (signal: AbortSignal) => (await createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() }).worlds.list(signal)).worlds;

/** The newest published version of each world that is in use. */
export function startableWorlds(worlds: readonly Pick<WorldSummary, "id" | "title" | "status" | "latestVersionId" | "latestVersionNumber">[]): CampaignWorldVersion[] {
  return worlds.flatMap((world) => world.status !== "archived" && world.latestVersionId && world.latestVersionNumber
    ? [{ worldId: world.id, worldTitle: world.title, worldVersionId: world.latestVersionId, versionNumber: world.latestVersionNumber }] : []);
}

export async function mountCampaignList(root: HTMLElement, signal: AbortSignal, campaigns: CampaignListPorts["campaigns"], ports: Pick<CampaignListPorts, "worlds" | "create"> = { worlds: listWorlds, create: openCreateCampaign }): Promise<void> {
  const document = root.ownerDocument, tools = root.querySelector<HTMLElement>(".campaign-library-tools")!;
  const list = root.querySelector<HTMLElement>("#campaign-index")!, message = root.querySelector<HTMLElement>("#campaign-list-message")!;
  const search = createField(document, "Find a campaign", { type: "search", placeholder: "Campaign, world, or character" });
  const show = createSelect(document, "Show", [{ value: "active", label: "Active" }, { value: "archived", label: "Archived" }, { value: "all", label: "All" }], "active");
  const sort = createSelect(document, "Sort by", [{ value: "updated-desc", label: "Last played" }, { value: "title", label: "Title" }], "updated-desc");
  search.id = "campaign-search";
  const start = createButton(document, "New campaign", { kind: "primary", onClick: async () => {
    start.disabled = true;
    message.replaceChildren();
    try {
      const versions = startableWorlds(await ports.worlds(signal));
      if (signal.aborted) return;
      start.disabled = false;
      if (versions.length) { ports.create(document, versions, start); return; }
      const link = document.createElement("a");
      link.href = "/app/worlds";
      link.textContent = "Open the World Library";
      message.append("A campaign needs a published world, and there is none yet. ", link);
    } catch (error) {
      if (!signal.aborted) message.textContent = error instanceof Error && error.message ? error.message : "The worlds could not be loaded. Try again.";
    } finally { start.disabled = false; }
  } });
  start.dataset.action = "new-campaign";
  tools.append(search, show, sort, start);

  const items = await campaigns(signal);
  if (signal.aborted) return;
  const row = (campaign: CampaignSummary) => {
    const link = document.createElement("a"), text = document.createElement("div"), title = document.createElement("h2"), world = document.createElement("p"), state = document.createElement("span");
    link.href = campaignEditorPath(campaign.id);
    title.textContent = campaign.title;
    world.textContent = [`${campaign.worldTitle} v${campaign.worldVersionNumber}`, campaign.selectedCharacterName].filter(Boolean).join(" · ");
    state.textContent = `${campaign.activeTurnNumber} ${campaign.activeTurnNumber === 1 ? "turn" : "turns"} · ${campaign.status}`;
    text.append(title, world);
    link.append(text, state);
    return link;
  };
  const render = () => {
    const shown = filterSortCampaigns(items, { query: search.value, status: show.value as CampaignCollectionOptions["status"], sort: sort.value as CampaignCollectionOptions["sort"] });
    if (shown.length) { list.replaceChildren(...shown.map(row)); return; }
    const empty = document.createElement("p");
    empty.className = "campaign-empty";
    empty.textContent = items.length ? search.value.trim() ? "No campaigns match this search." : "There are no such campaigns. Choose another kind to see the rest." : "There are no campaigns yet. Start one from a published world.";
    list.replaceChildren(empty);
  };
  search.addEventListener("input", render);
  show.addEventListener("change", render);
  sort.addEventListener("change", render);
  render();
}
