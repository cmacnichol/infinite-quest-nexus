import type { Page } from "@playwright/test";
import { castDetailSchema, editStartingProfileResultSchema, editStartingProfileSchema, startingProfileViewSchema, type EditStartingProfile } from "../../../packages/contracts/src/index.js";

/** The Starting Character's id in every fixture whose cast holds only that character. */
export const startingCharacterId = "66666666-6666-4666-8666-666666666666";

type StartingCharacterOptions = { name: string; profile?: unknown; revision: number; legacyCharacterText?: string; selectedCharacterId?: string | null; inheritedFromSnapshot?: boolean };

/**
 * The cast routes of a campaign whose cast holds only the Starting Character, with Cast editing off: the list, the
 * character's own read and the profile save, with the server's revision checks.
 */
export function startingCharacterCast({ name, profile = {}, revision, legacyCharacterText = "", selectedCharacterId = null, inheritedFromSnapshot = false }: StartingCharacterOptions) {
  let stored = startingProfileViewSchema.parse({ name, profile, revision, inheritedFromSnapshot, legacyCharacterText });
  let castRevision = 0;
  const boundary = { turnNumber: 1, timelineRevision: 0 }, capabilities = { castEditing: false };
  const character = () => ({ id: startingCharacterId, name: stored.name, aliases: [], origin: { kind: "protagonist", selectedCharacterId }, profile: {}, pinned: false, ignored: false,
    revision: castRevision, firstObservedTurn: 1, lastObservedTurn: 1 });
  const write = (change: { name?: string; profile?: unknown }) => {
    castRevision++;
    stored = startingProfileViewSchema.parse({ ...stored, ...change, inheritedFromSnapshot: false, revision: stored.revision + 1 });
  };
  return {
    get profile() { return stored; },
    /** Changes the profile as another tab would, so the open page's next save conflicts. */
    changeElsewhere: write,
    /** Answers the route after `/cast`, or returns null when this cast has no answer for it. */
    answer(method: string, tail: string, body?: unknown): { status: number; json: unknown } | null {
      if (method === "GET" && tail === "") return { status: 200, json: { revision: castRevision, boundary, characters: [character()], nextCursor: null, capabilities } };
      if (method === "GET" && tail === `/${startingCharacterId}`) return { status: 200, json: { ...castDetailSchema.parse({ character: character(), revision: castRevision, boundary, observations: [], overrides: [],
        identityEvents: [], unresolvedCandidateIds: [], startingProfile: stored }), capabilities } };
      if (method !== "PUT" || tail !== `/${startingCharacterId}/starting-profile`) return null;
      const input = editStartingProfileSchema.parse(body);
      if (input.expectedCastRevision !== castRevision || input.expectedProfileRevision !== stored.revision) {
        return { status: 409, json: { error: "Conflict", message: "The character changed.", code: "cast_revision_conflict", details: { code: "cast_revision_conflict" }, correlationId: "fixture-revision" } };
      }
      write({ name: input.name, profile: input.profile });
      return { status: 200, json: editStartingProfileResultSchema.parse({ character: character(), revision: castRevision, boundary, startingProfile: stored }) };
    }
  };
}

/** Answers the campaign's cast routes from `cast`. `beforeSave` runs first and sees each save the page sends. */
export async function routeStartingCharacterCast(page: Page, campaignId: string, cast: ReturnType<typeof startingCharacterCast>, beforeSave?: (input: EditStartingProfile) => void): Promise<void> {
  const base = `/api/v1/campaigns/${campaignId}/cast`;
  await page.route(url => url.pathname === base || url.pathname.startsWith(`${base}/`), route => {
    const method = route.request().method(), body = method === "GET" ? undefined : route.request().postDataJSON();
    if (method === "PUT") beforeSave?.(body);
    const answer = cast.answer(method, new URL(route.request().url()).pathname.slice(base.length), body);
    return answer ? route.fulfill(answer) : route.fallback();
  });
}
