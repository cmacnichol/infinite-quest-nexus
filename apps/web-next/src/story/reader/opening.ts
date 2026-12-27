import type { CampaignProjection } from "@infinite-quest/client-core";
import type { CampaignSummary } from "@infinite-quest/contracts";
import { actionButton, make, statusLine } from "../dom.js";
import { narrationLines } from "../narration.js";
import { storyPlayerPath } from "../../story-route.js";

export type OpeningState =
  | Readonly<{ kind: "loading" }>
  | Readonly<{ kind: "error" | "not_found"; message: string | null }>
  | Readonly<{ kind: "chooser"; campaigns: readonly CampaignSummary[] }>
  | Readonly<{ kind: "begin"; world: NonNullable<CampaignProjection["world"]>; hasProvider: boolean; writing: boolean }>;

/** A world can be published without a first action, and a turn needs one. */
export const openingAction = (world: Readonly<{ firstAction: string }>): string => world.firstAction.trim() || "Begin the adventure.";

/** What the page shows while there is no turn to read. */
export function drawOpening(document: Document, state: OpeningState): readonly HTMLElement[] {
  if (state.kind === "loading") {
    const status = statusLine(document, "story-status");
    status.dataset.storyStatus = "";
    status.textContent = "Loading Story…";
    return [status];
  }
  if (state.kind === "begin") {
    const background = make(document, "div", "story-prose story-background");
    background.dataset.storyBackground = "";
    background.append(...narrationLines(state.world.backgroundStory).map((line) => make(document, "p", "", line)));
    const firstAction = make(document, "p", "story-first-action", openingAction(state.world));
    firstAction.dataset.firstAction = "";
    if (state.writing) return [background, firstAction];
    const begin = actionButton(document, "begin-story", "Begin Story", "primary");
    begin.classList.add("story-begin");
    begin.disabled = !state.hasProvider;
    if (state.hasProvider) return [background, firstAction, begin];
    const setup = make(document, "a", "story-setup", "Set up a text provider");
    setup.href = "/app/settings?section=providers";
    setup.dataset.storySetup = "";
    return [background, firstAction, begin, setup];
  }
  const section = make(document, "section", "story-state");
  if (state.kind === "chooser") {
    section.append(make(document, "h1", "", "Choose a campaign"));
    if (!state.campaigns.length) section.append(make(document, "p", "", "No active campaigns are available yet."));
    else {
      const list = make(document, "ul", "story-campaign-list");
      for (const campaign of state.campaigns) {
        const item = make(document, "li"), link = make(document, "a", "story-campaign-link", campaign.title);
        link.href = storyPlayerPath(campaign.id);
        item.append(link);
        list.append(item);
      }
      section.append(list);
    }
    return [section];
  }
  section.dataset.storyError = "";
  section.append(make(document, "h1", "", state.kind === "not_found" ? "Story not found" : "Story unavailable"),
    make(document, "p", "", state.message ?? "The Story Player could not load this campaign."), actionButton(document, "retry-story", "Retry"));
  return [section];
}
