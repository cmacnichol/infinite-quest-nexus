import type { IllustrationSegment, TurnSummary } from "../../packages/contracts/src/index.js";

export const storyCampaignId = "11111111-1111-4111-8111-111111111111";
export const storyTurnId = (turnNumber: number, version = 0): string => `00000000-0000-4000-8000-${String(version * 10_000 + turnNumber).padStart(12, "0")}`;

/** An accepted turn, as the server sends it. */
export function storyTurn(turnNumber: number, changes: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id: storyTurnId(turnNumber), turnNumber, action: `Action ${turnNumber}`, inputMode: "action", inputModeSource: "explicit",
    narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
    acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null, ...changes
  };
}

export const storyTurns = (first: number, last: number): TurnSummary[] => Array.from({ length: last - first + 1 }, (_, index) => storyTurn(first + index));

/** One passage of a turn with as many finished pictures as `pictures` says. */
export function storyPassage(turn: TurnSummary, ordinal: number, text: string, pictures = 0, changes: Partial<IllustrationSegment> = {}): IllustrationSegment {
  const id = `${storyTurnId(turn.turnNumber)}-${ordinal}`;
  return {
    setId: `${turn.id}-set`, turnId: turn.id, setStatus: "completed", segmentWordCount: 300, imagesPerSegment: 1, promptMode: "direct",
    id, ordinal, startOffset: 0, endOffset: text.length, startWord: 0, endWord: 1, text, status: "completed", promptSource: "direct",
    directPrompt: `Drawing of: ${text}`, resolvedPrompt: `Drawing of: ${text}`,
    variants: Array.from({ length: pictures }, (_, variantIndex) => ({
      assetId: `${id}-${variantIndex}`, url: `/pictures/${turn.turnNumber}-${ordinal}-${variantIndex}.png`, variantIndex, prompt: `Picture ${variantIndex + 1} of: ${text}`,
      providerType: null, model: "test", createdAt: "2026-08-18T00:00:00.000Z", selectionReason: null, matchScore: null, matchThreshold: null, matchingAlgorithm: null
    })),
    imageJobId: null, imageJobStatus: null, providerStatus: null, providerProgress: null, errorMessage: null, promptJobStatus: null, ...changes
  } as IllustrationSegment;
}
