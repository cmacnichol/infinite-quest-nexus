import {
  parseEditableWorldDraft,
  parseWorldAggregate,
  type EditableWorldDraft,
  type WorldAggregate
} from "./world-editor-model";

export type WorldEditorApiErrorKind =
  | "conflict"
  | "not_found"
  | "invalid_response"
  | "network"
  | "request_failed";

export class WorldEditorApiError extends Error {
  readonly kind: WorldEditorApiErrorKind;
  readonly status: number | null;
  readonly details: unknown;
  /** The server's short name for the problem. Empty when it gave none. */
  readonly code: string;
  /** How long the server wants to be left alone, when it refused because of too many requests. */
  readonly retryAfterSeconds: number | null;

  constructor(
    kind: WorldEditorApiErrorKind,
    message: string,
    status: number | null,
    details?: unknown,
    code = "",
    retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = "WorldEditorApiError";
    this.kind = kind;
    this.status = status;
    this.details = details;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface WorldDraftSaveResponse {
  worldId: string;
  title: string;
  revision: number;
  content: EditableWorldDraft;
  updatedAt: string;
}

export interface WorldCoverAssetResponse {
  assetUrl: string;
}

export interface WorldShareLinkResponse {
  id: string;
  token: string;
  expiresAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

function parseDraftSaveResponse(value: unknown): WorldDraftSaveResponse {
  if (!isRecord(value) || typeof value.worldId !== "string" || typeof value.title !== "string" ||
      !isPositiveInteger(value.revision) || typeof value.updatedAt !== "string") {
    throw new Error("The World Editor returned an unexpected draft response.");
  }
  return {
    worldId: value.worldId,
    title: value.title,
    revision: value.revision,
    content: parseEditableWorldDraft(value.content),
    updatedAt: value.updatedAt
  };
}

const FORBIDDEN_DRAFT_IDENTITY_KEYS = new Set([
  "user_id",
  "userId",
  "owner_user_id",
  "ownerUserId"
]);

function ownerSafeDraftContent(draft: EditableWorldDraft): EditableWorldDraft {
  return Object.fromEntries(
    Object.entries(draft).filter(([key]) => !FORBIDDEN_DRAFT_IDENTITY_KEYS.has(key))
  ) as EditableWorldDraft;
}

function parseCoverAssetResponse(value: unknown): WorldCoverAssetResponse {
  if (!isRecord(value) || typeof value.assetUrl !== "string") {
    throw new Error("The World Editor returned an unexpected cover response.");
  }
  return { assetUrl: value.assetUrl };
}

export async function fetchJson(url: string, init: RequestInit): Promise<{ response: Response; value: unknown }> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new WorldEditorApiError(
      "network",
      error instanceof Error ? error.message : "The World Editor request failed.",
      null
    );
  }

  if (response.status === 204) return { response, value: null };
  const text = await response.text();
  let value: unknown;
  try {
    // Some successful answers, for example to a deletion, have no content.
    value = text || !response.ok ? JSON.parse(text) : null;
  } catch {
    if (response.ok) {
      throw new WorldEditorApiError(
        "invalid_response",
        "The World Editor returned an unexpected response.",
        response.status
      );
    }
    value = null;
  }

  if (!response.ok) {
    const body = isRecord(value) ? value : {};
    const kind: WorldEditorApiErrorKind = response.status === 409
      ? "conflict"
      : response.status === 404
        ? "not_found"
        : "request_failed";
    throw new WorldEditorApiError(
      kind,
      typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : `Request failed with status ${response.status}.`,
      response.status,
      body.details,
      typeof body.code === "string" ? body.code : "",
      Number(response.headers.get("Retry-After")) || null
    );
  }

  return { response, value };
}

function invalidSuccessResponse(response: Response, error: unknown): never {
  throw new WorldEditorApiError(
    "invalid_response",
    error instanceof Error ? error.message : "The World Editor returned an unexpected response.",
    response.status
  );
}

export async function loadWorld(worldId: string, signal?: AbortSignal): Promise<WorldAggregate> {
  const { response, value } = await fetchJson(`/api/v1/worlds/${encodeURIComponent(worldId)}`, {
    headers: { Accept: "application/json" },
    signal
  });
  try {
    return parseWorldAggregate(value);
  } catch (error) {
    return invalidSuccessResponse(response, error);
  }
}

export async function saveWorldDraft(
  worldId: string,
  expectedRevision: number,
  draft: EditableWorldDraft,
  signal?: AbortSignal
): Promise<WorldDraftSaveResponse> {
  const { response, value } = await fetchJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/draft`, {
    method: "PUT",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      expectedRevision,
      title: draft.world.title,
      content: ownerSafeDraftContent(draft)
    }),
    signal
  });
  try {
    return parseDraftSaveResponse(value);
  } catch (error) {
    return invalidSuccessResponse(response, error);
  }
}

export async function setWorldCoverAsset(
  worldId: string,
  assetId: string | null,
  idempotencyKey: string,
  signal?: AbortSignal
): Promise<WorldCoverAssetResponse> {
  const { response, value } = await fetchJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/cover-asset`, {
    method: "PUT",
    headers: { Accept: "application/json", "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ assetId }),
    signal
  });
  try {
    return parseCoverAssetResponse(value);
  } catch (error) {
    return invalidSuccessResponse(response, error);
  }
}

export async function createWorldShareLink(
  worldId: string,
  worldVersionId: string,
  signal?: AbortSignal
): Promise<WorldShareLinkResponse> {
  const { response, value } = await fetchJson(`/api/v1/worlds/${encodeURIComponent(worldId)}/share-links`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ worldVersionId, expiresInSeconds: 604800 }),
    signal
  });
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.token !== "string" || typeof value.expiresAt !== "string") {
    return invalidSuccessResponse(response, new Error("The World Editor returned an unexpected share-link response."));
  }
  return { id: value.id, token: value.token, expiresAt: value.expiresAt };
}
