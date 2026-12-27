import { filterSortCampaigns } from "@infinite-quest/client-core";
import { browserDeviceStorage, createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import type { WorldSummary } from "@infinite-quest/contracts";
import { mountAppShell } from "../app-shell-lifecycle.js";
import { campaignApi, loadCampaigns, type CampaignSummary } from "../campaign-editor-api.js";
import { campaignEditorPath } from "../campaign-editor-model.js";
import { formatCost } from "../campaigns/campaign-costs.js";
import { startableWorlds } from "../campaigns/campaign-list.js";
import { openCreateCampaign } from "../campaigns/create-campaign.js";
import { createStoryResumeStore, nextStory } from "../navigation/story-resume.js";
import { storyPlayerPath } from "../story-route.js";
import { problemText } from "../ui/blocks.js";
import { createButton } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { loadUserProfile } from "../user-profile-api.js";
import type { MountedPage } from "../world-library-page.js";
import { installArtworkFallback, safeArtworkUrl } from "../world-library.js";
import "./home.css";

const RECENT = 5, HINT_WAIT_MS = 3000;

/** What all of the player's worlds and campaigns add up to. */
export interface LibraryFigures {
  readonly worlds?: Readonly<{ available?: number; published?: number; total?: number }>;
  readonly campaigns?: Readonly<{ open?: number; archived?: number; total?: number }>;
  readonly turns?: Readonly<{ accepted?: number }>;
  readonly providerCosts?: Readonly<{ hasReportedCosts?: boolean; totals?: readonly Readonly<{ currency: string; amount: string | number }>[] }>;
}

export interface HomePorts {
  campaigns(signal: AbortSignal): Promise<readonly CampaignSummary[]>;
  worlds(signal: AbortSignal): Promise<readonly WorldSummary[]>;
  figures(signal: AbortSignal): Promise<LibraryFigures>;
  /** The campaign that was read last on this device. */
  lastRead(signal: AbortSignal): Promise<string | null>;
  /** False when no provider profile can write story text. */
  hasTextProvider(signal: AbortSignal): Promise<boolean>;
  readonly create: typeof openCreateCampaign;
}

const nexusApi = () => createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() });

const homePorts = (view: Window): HomePorts => ({
  campaigns: loadCampaigns,
  worlds: async (signal) => (await nexusApi().worlds.list(signal)).worlds,
  figures: (signal) => campaignApi.general<LibraryFigures>("/api/v1/dashboard/stats", signal),
  async lastRead(signal) {
    const storage = browserDeviceStorage(view);
    storage.activate(await loadUserProfile(signal));
    return createStoryResumeStore(storage).read();
  },
  hasTextProvider: async (signal) => (await nexusApi().providers.list(signal)).providers.some((provider) => provider.providerRole === "text" && provider.enabled),
  create: openCreateCampaign
});

const count = (value: number | undefined, one: string, many: string) => `${(value ?? 0).toLocaleString()} ${value === 1 ? one : many}`;
const played = (campaign: CampaignSummary) => campaign.updatedAt ? new Date(campaign.updatedAt).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
const setting = (campaign: CampaignSummary) => [campaign.worldTitle, campaign.selectedCharacterName].filter(Boolean).join(" · ");

/** `/app/`: the story to go on with, the others, and a new one. */
export function mountHomePage(root: HTMLElement, options: Partial<HomePorts> = {}): MountedPage {
  const shell = mountAppShell(root, `<main id="main-content" data-page="home" class="home-page"><h1>Home</h1></main>`, "home");
  const document = root.ownerDocument, view = document.defaultView!, ports = { ...homePorts(view), ...options }, controller = new AbortController(), { signal } = controller;
  const live = () => !signal.aborted;
  const text = <K extends keyof HTMLElementTagNameMap>(tag: K, content = "", className = "") => {
    const element = document.createElement(tag);
    if (content) element.textContent = content;
    if (className) element.className = className;
    return element;
  };
  const link = (label: string, href: string, className = "") => Object.assign(text("a", label, className), { href });

  /** The parts of the page need the same lists. A list that failed is asked for again. */
  const once = <T>(read: () => Promise<T>) => {
    let reading: Promise<T> | null = null;
    return () => reading ??= read().catch((error: unknown) => { reading = null; throw error; });
  };
  const worlds = once(() => ports.worlds(signal));
  const campaigns = once(async () => {
    // Which story was read last is only a hint. The campaigns do not wait long for it.
    const hint = Promise.race([ports.lastRead(signal).catch(() => null), new Promise<null>((resolve) => { view.setTimeout(() => resolve(null), HINT_WAIT_MS); })]);
    const [all, last] = await Promise.all([ports.campaigns(signal), hint]);
    const active = filterSortCampaigns(all), next = nextStory(last, active);
    return { all, next, others: active.filter((campaign) => campaign !== next) };
  });

  function newCampaign(kind: "primary" | "secondary"): HTMLElement {
    const place = text("div", "", "home-new"), problem = text("p");
    problem.setAttribute("role", "status");
    const start = createButton(document, "New campaign", { kind, onClick: async () => {
      if (start.disabled) return;
      start.disabled = true;
      problem.replaceChildren();
      try {
        const versions = startableWorlds(await worlds());
        if (!live()) return;
        if (versions.length) ports.create(document, versions, start);
        else problem.append("A campaign needs a published world, and there is none yet. ", link("Open worlds", "/app/worlds"));
      } catch (error) { if (live()) problem.textContent = problemText(error); }
      start.disabled = false;
    } });
    start.dataset.action = "new-campaign";
    place.append(start, problem);
    return place;
  }

  async function story(): Promise<Node> {
    const { all, next } = await campaigns(), section = text("section", "", "home-story"), content = text("div");
    if (!next) {
      content.append(text("h2", all.length ? "Start another story" : "Start your first story"),
        text("p", all.length ? "All of your campaigns are archived. You can bring one back from its Data page." : "A story begins with a world. Choose one that is published, pick a character, and write the first turn."), newCampaign("primary"),
        link(all.length ? "Open campaigns" : "Open worlds", all.length ? campaignEditorPath() : "/app/worlds"));
      section.append(content);
      return section;
    }
    const meta = [next.activeTurnNumber ? `Turn ${next.activeTurnNumber}` : "Not started", played(next)].filter(Boolean).join(" · ");
    const go = link(next.activeTurnNumber ? "Continue your story" : "Begin this story", storyPlayerPath(next.id), "home-continue");
    content.append(text("h2", next.title), text("p", setting(next)), text("p", meta), go, link("Campaign settings", campaignEditorPath(next.id, "story")));
    section.append(content);
    // The picture comes on its own. The story can be opened without it.
    void worlds().then((list) => {
      const source = safeArtworkUrl(list.find((world) => world.id === next.worldId)?.imageUrl ?? "", view.location?.origin ?? "http://localhost");
      if (!source || !live()) return;
      const image = text("img");
      image.alt = "";
      installArtworkFallback(image, () => document.createComment("no picture"));
      image.src = source;
      section.prepend(image);
    }, () => undefined);
    return section;
  }

  async function recent(): Promise<Node> {
    const { others } = await campaigns(), part = document.createDocumentFragment();
    if (!others.length) { part.append(text("p", "Your other campaigns will be listed here.")); return part; }
    const list = text("ul", "", "home-recent");
    list.append(...others.slice(0, RECENT).map((campaign) => {
      const item = text("li");
      item.append(link(campaign.title, storyPlayerPath(campaign.id)), text("span", setting(campaign)), text("span", [count(campaign.activeTurnNumber, "turn", "turns"), played(campaign)].filter(Boolean).join(" · ")));
      return item;
    }));
    part.append(list);
    return part;
  }

  async function figures(): Promise<Node> {
    const { worlds: library, campaigns: stories, turns, providerCosts } = await ports.figures(signal), list = text("dl", "", "home-figures");
    const costs = new Map<string, number>();
    for (const { currency, amount } of providerCosts?.hasReportedCosts === false ? [] : providerCosts?.totals ?? []) costs.set(currency, (costs.get(currency) ?? 0) + Number(amount));
    for (const [label, value, more] of [
      ["Worlds", (library?.available ?? 0).toLocaleString(), `${(library?.published ?? 0).toLocaleString()} published`],
      ["Campaigns", (stories?.open ?? 0).toLocaleString(), `${stories?.archived ? stories.archived.toLocaleString() : "none"} archived`],
      ["Accepted turns", (turns?.accepted ?? 0).toLocaleString(), "in all campaigns"],
      ["Reported costs", costs.size ? [...costs].map(([currency, amount]) => formatCost(amount, currency)).join(", ") : "None", "from providers that report prices"]
    ] as const) {
      const item = text("div");
      item.append(text("dt", label), text("dd", value), text("dd", more));
      list.append(item);
    }
    return list;
  }

  const section = (title: string, part: HTMLElement, ...tools: Node[]) => {
    const element = text("section", "", "home-section"), header = text("header");
    header.append(text("h2", title), ...tools);
    element.append(header, part);
    return element;
  };
  // Without a provider for story text no story can go on. The page does not wait for the answer, and a failed request says nothing about it.
  const setup = text("div", "", "home-setup");
  setup.setAttribute("role", "status");
  void ports.hasTextProvider(signal).then((ready) => {
    if (ready || !live()) return;
    setup.append(text("p", "No story text provider is set up yet. Nexus needs one to write your story."), link("Set up a story text provider", "/app/settings?section=providers"));
  }, () => undefined);

  root.querySelector("main")!.append(
    setup,
    loadPart(document, { name: "your stories", live, load: story }),
    section("Recent campaigns", loadPart(document, { name: "the recent campaigns", live, load: recent }), link("All campaigns", campaignEditorPath()), newCampaign("secondary")),
    section("Your library", loadPart(document, { name: "the figures", live, load: figures }))
  );
  return { dispose() { controller.abort(); shell.dispose(); } };
}
