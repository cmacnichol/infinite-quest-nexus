import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { vi } from "vitest";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { characterProfileSchema, worldContentSchema } from "../../packages/contracts/src/world-library.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { withAuxiliaryText, type AuxiliaryMock } from "./auxiliary-text.js";
import { storeStartingProfile } from "./starting-profile.js";

export const fleshOutAnswer = (proposals: unknown) => ({ content: JSON.stringify({ proposals }), responseId: "r", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} });

/** A Game campaign with a world character, one accepted turn, and a text provider that answers what the test sets. */
export async function castFleshOutFixture(pool: DatabasePool, ownerUserId: string, extend?: (app: FastifyInstance, resolveOwner: () => Promise<{ ownerUserId: string }>) => Promise<void>,
  context: { castContextEnabled?: boolean; storyMemoryCapability?: "r3" } = {}) {
  const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnId = randomUUID(), narration = "Mara has blue eyes. Ilya waits.";
  const scope = { ownerUserId, campaignId }, boundary = { turnNumber: 1, timelineRevision: 0 };
  const content = worldContentSchema.parse({ world: { title: "Fixture", premise: "A drowned coast.", tone: "Quiet", genre: "Mystery" }, rpgStats: [{ id: "grit", name: "STAT-CANARY", value: 41, min: 0, max: 99, note: "" }],
    playableCharacters: [{ id: "ilya", name: "Ilya", campaignUse: "supporting", characterText: "", profile: characterProfileSchema.parse({ story: { role: "Keeper" } }) }] });
  await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Flesh out')", [worldId, ownerUserId]);
  await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [versionId, worldId, ownerUserId, JSON.stringify(content)]);
  await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Flesh out',1)",
    [campaignId, ownerUserId, versionId]);
  await storeStartingProfile(pool, campaignId, { name: "Iven", profile: characterProfileSchema.parse({ story: { role: "Scout" } }) });
  await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)", [turnId, ownerUserId, campaignId, narration]);
  const execute = vi.fn(async (_request: { systemPrompt: string; input: string }) => fleshOutAnswer([]));
  const auxiliary: { current: AuxiliaryMock | null } = { current: null };
  const providers = withAuxiliaryText({ resolution: { resolveDirect: vi.fn(async (): Promise<unknown> => ({ status: "resolved", providerProfileId: randomUUID(), model: "m" })) }, execution: { text: vi.fn(async () => ({ execute, model: "m", contextWindowTokens: 100_000, maxOutputTokens: 4096 })) } }, () => auxiliary.current,
    async () => (await pool.query<{ choice: string }>("SELECT COALESCE(auxiliary_provider_profile_id::text,auxiliary_model_choice) AS choice FROM campaigns WHERE id=$1", [campaignId])).rows[0]!.choice);
  const config = { castEditingEnabled: true, castPresetsEnabled: true, castLifecycleEnabled: true, castDiscoveryEnabled: true, ...context } as const;
  const repository = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true, lifecycleEnabled: true, discoveryEnabled: true });
  const app = Fastify();
  let owner = ownerUserId;
  await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool, config as never, providers as never), enabled: true, presetsEnabled: true, lifecycleEnabled: true, resolveOwner: async () => ({ ownerUserId: owner }) });
  await extend?.(app, async () => ({ ownerUserId: owner }));
  const base = `/api/v1/campaigns/${campaignId}/cast`;
  const evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1" };
  const fences = async () => { const list = (await app.inject({ url: base })).json(); return { expectedCastRevision: list.revision as number, expectedBoundary: boundary }; };
  const write = async () => ({ ...await fences(), idempotencyKey: randomUUID() });
  const people = async () => (await app.inject({ url: base })).json().characters as { id: string; name: string; revision: number; origin: { kind: string } }[];
  const mention = (characterId: string, quote: string) => repository.applyBatch(scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "mention", characterId, evidence: { ...evidence, quote } }] });
  async function add(name = "Mara") { const reply = await app.inject({ method: "POST", url: base, payload: { ...await write(), name, aliases: [], profile: {} } }); return reply.json().character.id as string; }
  async function addFromWorld() {
    const preview = await repository.fromWorldPreview!(scope, { characterId: "ilya" });
    return (await repository.fromWorld!(scope, { characterId: "ilya", expectedWorldVersionId: versionId, previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() })).character.id;
  }
  const preview = async (id: string, extra: Record<string, unknown> = {}) => app.inject({ method: "POST", url: `${base}/${id}/flesh-out-preview`, payload: { ...await fences(), ...extra } });
  return { app, base, scope, boundary, campaignId, worldId, versionId, turnId, narration, evidence, execute, auxiliary, providers, repository, fences, write, people, mention, add, addFromWorld, preview,
    events: async () => (await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM campaign_cast_events WHERE campaign_id=$1", [campaignId])).rows[0]!.count,
    detail: async (id: string) => (await app.inject({ url: `${base}/${id}` })).json(), signInAs(id: string) { owner = id; } };
}
