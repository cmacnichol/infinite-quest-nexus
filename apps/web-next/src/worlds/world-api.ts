import { createWorldShareLink, fetchJson, setWorldCoverAsset } from "../world-editor-api.js";

export type PublishedVersion = Readonly<{ id: string; versionNumber: number; releaseNotes?: string | null }>;

/** Published versions to choose from, the newest first. */
export const versionOptions = (versions: readonly PublishedVersion[]) => [...versions].sort((one, other) => other.versionNumber - one.versionNumber)
  .map(({ id, versionNumber, releaseNotes }) => ({ value: id, label: `Version ${versionNumber}${releaseNotes ? ` · ${releaseNotes.replace(/\s+/gu, " ").slice(0, 80)}` : ""}` }));

export interface WorldShare {
  readonly id: string;
  readonly worldVersionId: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly redeemedCount: number;
}

export interface CoverJob {
  readonly id: string;
  readonly status: "queued" | "generating" | "provider_pending" | "downloading" | "completed" | "recoverable" | "failed" | "cancelled" | "expired";
  readonly providerStatus?: string | null;
  readonly providerProgress?: number | null;
  readonly providerQueuePosition?: number | null;
  readonly providerEtaAt?: string | null;
  readonly errorMessage?: string | null;
  readonly assetUrl?: string | null;
}

const worldUrl = (worldId: string, rest = "") => `/api/v1/worlds/${encodeURIComponent(worldId)}${rest}`;

async function send<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const { value } = await fetchJson(url, {
    method, signal, headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return value as T;
}

/** What can be done with a world beside editing its draft. */
export const worldApi = {
  publish: (worldId: string, expectedRevision: number, releaseNotes: string) =>
    send<{ versionNumber: number }>("POST", worldUrl(worldId, "/publish"), { expectedRevision, releaseNotes }),
  setStatus: (worldId: string, status: "draft" | "active" | "archived") => send<unknown>("PATCH", worldUrl(worldId), { status }),
  remove: (worldId: string, expectedTitle: string) => send<unknown>("DELETE", worldUrl(worldId), { confirmation: "DELETE", expectedTitle }),
  removeVersion: (worldId: string, worldVersionId: string, expectedVersionNumber: number) =>
    send<unknown>("DELETE", worldUrl(worldId, `/versions/${encodeURIComponent(worldVersionId)}`), { confirmation: "DELETE", expectedVersionNumber }),
  fork: (worldId: string, title: string, sourceWorldVersionId: string) => send<{ worldId: string }>("POST", worldUrl(worldId, "/fork"), { title, sourceWorldVersionId }),
  exportUrl: (worldId: string, worldVersionId: string) => worldUrl(worldId, `/export?worldVersionId=${encodeURIComponent(worldVersionId)}`),
  shares: async (worldId: string) => (await send<{ shares: WorldShare[] }>("GET", worldUrl(worldId, "/share-links"))).shares,
  share: (worldId: string, worldVersionId: string) => createWorldShareLink(worldId, worldVersionId),
  revokeShare: (worldId: string, shareId: string) => send<unknown>("DELETE", worldUrl(worldId, `/share-links/${encodeURIComponent(shareId)}`)),
  // Every choice has its own key. Without one, the server answers an earlier choice of the same picture again and changes nothing.
  setCover: async (worldId: string, assetId: string | null) => (await setWorldCoverAsset(worldId, assetId, crypto.randomUUID())).assetUrl,
  /** Always a new picture. The server would otherwise return the last finished one, also after the cover was removed. */
  generateCover: (worldId: string, prompt: string) =>
    send<CoverJob>("POST", worldUrl(worldId, "/cover"), { prompt, size: "1024x1536", aspectRatio: "2:3", quality: "auto", outputFormat: "png", replace: true }),
  /** The newest cover job, or null for a world that never had one. */
  coverJob: (worldId: string, signal?: AbortSignal) => send<CoverJob | null>("GET", worldUrl(worldId, "/cover-job"), undefined, signal),
  imageJob: (jobId: string, signal?: AbortSignal) => send<CoverJob>("GET", `/api/v1/image-jobs/${encodeURIComponent(jobId)}`, undefined, signal)
};

export type WorldApi = typeof worldApi;
