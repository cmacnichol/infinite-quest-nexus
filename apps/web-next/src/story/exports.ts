import type { CampaignProjection } from "@infinite-quest/client-core";
import type { IllustrationSegmentsResponse } from "@infinite-quest/contracts";
import type { StoryPrintSnapshot, StoryToolBrowser } from "../story-player-tools.js";
import storyPrintCss from "../story-print.css?inline";

/** The first picture of every passage of a turn. */
function pictureUrls(turn: CampaignProjection["turns"][number], segments: IllustrationSegmentsResponse["segments"]): readonly string[] {
  const urls = segments
    .filter((segment) => segment.turnId === turn.id)
    .sort((left, right) => left.ordinal - right.ordinal)
    .flatMap((segment) => [...segment.variants].sort((left, right) => left.variantIndex - right.variantIndex)[0]?.url ?? []);
  return urls.length ? urls : turn.imageUrl ? [turn.imageUrl] : [];
}

export const printSnapshot = (title: string, turns: CampaignProjection["turns"], segments: IllustrationSegmentsResponse["segments"]): StoryPrintSnapshot => ({
  title,
  turns: turns.map((turn) => ({ turnNumber: turn.turnNumber, action: turn.action, narration: turn.narration, imageUrls: pictureUrls(turn, segments) }))
});

export function exportBrowser(document: Document): StoryToolBrowser {
  const view = document.defaultView;
  return {
    document,
    createObjectUrl: (blob) => URL.createObjectURL(blob),
    revokeObjectUrl: (url) => URL.revokeObjectURL(url),
    openPrintWindow: (url, target) => view?.open(url, target) as never,
    printOrigin: view?.location?.origin,
    printStyles: storyPrintCss
  };
}
