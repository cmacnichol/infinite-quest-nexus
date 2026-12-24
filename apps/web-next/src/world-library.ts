export { worldEditorPath } from "./world-editor-model";

export interface WorldPreview {
  title?: unknown;
  premise?: unknown;
  backgroundStory?: unknown;
}

export interface WorldSummary {
  id: string;
  title: string;
  status: "draft" | "active" | "archived";
  imageUrl: string;
  campaignCount: number;
  updatedAt: string;
  /** The newest published version. Null for a world that was never published. */
  latestVersionId: string | null;
  latestVersionNumber: number | null;
  latestPreview: WorldPreview | null;
  draftPreview: WorldPreview | null;
}

export interface WorldListResponse {
  worlds: WorldSummary[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalPreview(value: unknown): WorldPreview | null {
  if (!isRecord(value)) return null;
  return {
    title: value.title,
    premise: value.premise,
    backgroundStory: value.backgroundStory
  };
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseWorldListResponse(value: unknown): WorldListResponse {
  if (!isRecord(value) || !Array.isArray(value.worlds)) {
    throw new Error("The World Library returned an unexpected response.");
  }

  const worlds = value.worlds.map((entry) => {
    if (!isRecord(entry)) {
      throw new Error("A World Library entry was invalid.");
    }

    const id = readText(entry.id);
    const title = readText(entry.title);
    const status = entry.status;
    const campaignCount = entry.campaignCount;

    if (!id || !title || !["draft", "active", "archived"].includes(String(status))) {
      throw new Error("A World Library entry was missing required information.");
    }
    if (!Number.isInteger(campaignCount) || Number(campaignCount) < 0) {
      throw new Error("A World Library entry had an invalid campaign count.");
    }

    return {
      id,
      title,
      status: status as WorldSummary["status"],
      imageUrl: readText(entry.imageUrl),
      campaignCount: Number(campaignCount),
      updatedAt: readText(entry.updatedAt),
      latestVersionId: readText(entry.latestVersionId) || null,
      latestVersionNumber: Number.isInteger(entry.latestVersionNumber) ? Number(entry.latestVersionNumber) : null,
      latestPreview: optionalPreview(entry.latestPreview),
      draftPreview: optionalPreview(entry.draftPreview)
    };
  });

  return { worlds };
}

export function worldDescription(world: WorldSummary): string {
  const preview = world.latestPreview ?? world.draftPreview;
  return readText(preview?.premise) || readText(preview?.backgroundStory) || "Description not available.";
}

export type WorldFilter = "current" | WorldSummary["status"];

/** The worlds of one kind that match a search. Archived worlds are only shown when they are asked for. */
export function filterWorlds(worlds: readonly WorldSummary[], query: string, show: WorldFilter = "current", sort: "updated" | "title" = "updated"): WorldSummary[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const byTitle = (left: WorldSummary, right: WorldSummary) => left.title.localeCompare(right.title, undefined, { sensitivity: "base", numeric: true });
  return worlds
    .filter((world) => show === "current" ? world.status !== "archived" : world.status === show)
    .filter((world) => `${world.title} ${worldDescription(world)}`.toLocaleLowerCase().includes(normalizedQuery))
    .toSorted((left, right) => sort === "title" ? byTitle(left, right) : (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0));
}

export function safeArtworkUrl(candidate: string, origin: string): string {
  if (!candidate.trim()) return "";
  try {
    const url = new URL(candidate, origin);
    if (url.origin === origin || url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    return "";
  }
  return "";
}

export function installArtworkFallback(image: HTMLElement, createFallback: () => Node): void {
  image.addEventListener("error", () => image.replaceWith(createFallback()), { once: true });
}
