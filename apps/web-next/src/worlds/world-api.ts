import { createWorldShareLink, fetchJson, setWorldCoverAsset, WorldEditorApiError } from "../world-editor-api.js";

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
  setCover: async (worldId: string, assetId: string | null) => (await setWorldCoverAsset(worldId, assetId)).assetUrl,
  generateCover: (worldId: string, prompt: string, replace: boolean) =>
    send<CoverJob>("POST", worldUrl(worldId, "/cover"), { prompt, size: "1024x1536", aspectRatio: "2:3", quality: "auto", outputFormat: "png", replace }),
  /** The newest cover job. A world that never had one gets an empty answer. */
  coverJob: async (worldId: string, signal?: AbortSignal): Promise<CoverJob | null> => {
    try { return await send<CoverJob | null>("GET", worldUrl(worldId, "/cover-job"), undefined, signal); }
    catch (error) {
      if (error instanceof WorldEditorApiError && error.kind === "invalid_response") return null;
      throw error;
    }
  },
  imageJob: (jobId: string, signal?: AbortSignal) => send<CoverJob>("GET", `/api/v1/image-jobs/${encodeURIComponent(jobId)}`, undefined, signal)
};

export type WorldApi = typeof worldApi;
