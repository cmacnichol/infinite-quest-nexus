export const CAMPAIGN_SECTIONS = [
  "overview", "story", "characters", "state", "history", "chronicle", "illustrations", "prompts", "world-transfer", "data"
] as const;

export type CampaignSection = typeof CAMPAIGN_SECTIONS[number];

export const CAMPAIGN_SECTION_LABELS: Record<CampaignSection, string> = {
  overview: "Overview",
  story: "Story",
  characters: "Characters",
  state: "State",
  history: "History",
  chronicle: "Chronicle",
  illustrations: "Illustrations",
  prompts: "Prompts",
  "world-transfer": "World & Transfer",
  data: "Data"
};

export interface CampaignRoute {
  campaignId: string | null;
  section: CampaignSection;
}

export function campaignEditorPath(campaignId?: string, section: CampaignSection = "overview"): string {
  return campaignId ? `/app/campaigns/${encodeURIComponent(campaignId)}/${section}` : "/app/campaigns";
}

export function campaignRouteFromPath(pathname: string): CampaignRoute | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "app" || parts[1] !== "campaigns") return null;
  const campaignId = parts[2] ? decodeURIComponent(parts[2]) : null;
  // Older links name one character.
  const requested = parts[3] === "character" ? "characters" : parts[3];
  return { campaignId, section: CAMPAIGN_SECTIONS.find((section) => section === requested) ?? "overview" };
}

export function firstNarrationSentence(value: unknown): string {
  const narration = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!narration) return "No narration recorded.";
  if (typeof Intl.Segmenter === "function") {
    const segment = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(narration)[Symbol.iterator]().next().value;
    if (segment?.segment) return String(segment.segment).trim();
  }
  return narration.match(/^.*?[.!?](?:[\"'’”)]|$)/)?.[0]?.trim() ?? narration;
}
