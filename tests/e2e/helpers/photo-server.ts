import type { Page, Request } from "@playwright/test";
import { castPhotoHistorySchema, castPhotoJobResultSchema, type CastPhotoHistory } from "../../../packages/contracts/src/index.js";

type Photo = Omit<CastPhotoHistory["photos"][number], "current">;
export const libraryAssetId = "eeeeeeee-0000-4000-8000-000000000001";

/** The photos of one character, as the server keeps them. The host adds its own answer for a change. */
export function createPhotoServer({ provider, hasAppearance = true }: { provider: boolean; hasAppearance?: boolean }) {
  const photos: Photo[] = [];
  let shown: string | null = null, uploads = 0, job: CastPhotoHistory["generation"]["job"] = null;
  const put = (assetId: string | null, source: Photo["source"]) => {
    if (assetId && !photos.some((photo) => photo.assetId === assetId)) photos.unshift({ assetId, source, setAt: new Date(Date.UTC(2026, 11, 1, 10, photos.length)).toISOString() });
    shown = assetId;
  };
  return {
    get current() { return photos.find((photo) => photo.assetId === shown) ?? null; },
    get uploads() { return uploads; },
    /** Ends the running portrait. `link` is what the server does for a campaign. */
    finish(assetId: string, link: boolean) { job = { ...job!, status: "completed", assetId }; const before = shown; put(assetId, "generated"); if (!link) shown = before; },
    answer(method: string, action: string, request: Request): { status: number; json?: unknown; changed?: boolean; job?: boolean } {
      if (method === "GET") return { status: 200, json: castPhotoHistorySchema.parse({ photos: photos.map((photo) => ({ ...photo, current: photo.assetId === shown })), generation: { available: provider, hasAppearance, job } }) };
      if (action === "photo/generate") { job = { id: crypto.randomUUID(), status: "running", assetId: null }; return { status: 202, job: true, json: castPhotoJobResultSchema.parse({ job }) }; }
      if (action === "photo/upload") { uploads++; put(crypto.randomUUID(), "uploaded"); return { status: 201, changed: true }; }
      put(method === "DELETE" ? null : request.postDataJSON().assetId, "library");
      return { status: 200, changed: true };
    }
  };
}
export type PhotoServer = ReturnType<typeof createPhotoServer>;

/** Every stored picture, and a library with one picture. Call it after the API routes of the page. */
export async function routePictures(page: Page): Promise<void> {
  const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#557"/><circle cx="100" cy="80" r="40" fill="#caa"/></svg>`;
  await page.route(/\/api\/v1\/assets\/[0-9a-f-]{36}(?:\/thumbnail)?$/u, (route) => route.fulfill({ contentType: "image/svg+xml", body: picture }));
  await page.route(/\/api\/v1\/assets\?/u, (route) => route.fulfill({ json: { total: 1, nextCursor: null, facets: {}, assets: [{ id: libraryAssetId, title: "Harbor portrait", url: `/api/v1/assets/${libraryAssetId}`,
    thumbnailUrl: `/api/v1/assets/${libraryAssetId}/thumbnail`, alt: "", origin: "uploaded", createdAt: "2026-12-01T10:00:00.000Z", tags: [], reuseScope: "owner_library", reviewStatus: "eligible" }] } }));
}
export const photoFile = (name = "portrait.png") => ({ name, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgo=", "base64") });
