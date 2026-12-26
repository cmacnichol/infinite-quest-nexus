import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deriveTextExecutionPlan, readTextExecutionRouteBasis, textExecutionRouteBasisHash, type TextExecutionRouteBasis
} from "../../packages/contracts/src/text-execution-plan.js";
import { stableJsonHash } from "../../packages/contracts/src/provider-output-schema.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, type DatabasePool } from "../../packages/database/src/pool.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

type OptionalFields<T> = { [K in keyof T as object extends Pick<T, K> ? K : never]-?: NonNullable<T[K]> };

/** Every field that a route may leave out. The type demands a new entry when the contract gets a new field. */
const optionalFields: OptionalFields<TextExecutionRouteBasis> = {
  authorityRevision: "authority-v1",
  chatCompletions: { preset: "modern", tokenLimitField: "max_tokens", instructionRole: "system", sampling: true, streamUsageOption: true, jsonObject: true },
  openAiResponses: { dialectRevision: 6, reasoningEffort: "low" },
  responseCache: { enabled: true, ttlSeconds: 600 }
};

const operationPrompt = "Write one illustration prompt.";
const required = {
  version: 2 as const, selection: { kind: "model" as const, modelId: "route-check-model" }, preset: null,
  candidates: [{ modelId: "route-check-model", providerPolicy: {}, contextWindowTokens: 8192, maxOutputTokens: 1024 }],
  presetSystemPrompt: "Answer briefly.", parameters: { temperature: 0.3 }, endpointReference: "route-check-endpoint",
  credentialReference: null, profileRevision: "profile-v1", requestTimeoutMs: 30_000, protocolVersion: "text-schema-adapter-v2"
};

integration("the database check of a frozen text route", () => {
  let pool: DatabasePool;

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
  });
  afterAll(async () => { await pool.end(); });

  const accepted = async (basis: object, plan: object) => (await pool.query<{ valid: boolean }>(
    "SELECT valid_derived_text_execution_plan($1::jsonb,$2::jsonb,$3) AS valid", [JSON.stringify(basis), JSON.stringify(plan), operationPrompt]
  )).rows[0]!.valid;

  const routes: [string, Partial<TextExecutionRouteBasis>][] = [
    ["no optional field", {}],
    ...Object.entries(optionalFields).map(([field, value]): [string, Partial<TextExecutionRouteBasis>] => [field, { [field]: value }]),
    ["a preset that only sets the cache time", { responseCache: { ttlSeconds: 86_400 } }],
    ["a preset that switches the cache off", { responseCache: { enabled: false } }]
  ];
  it.each(routes)("accepts what the contract accepts: %s", async (_name, fields) => {
    const draft = { ...required, ...fields };
    const basis = readTextExecutionRouteBasis({ ...draft, routeBasisHash: textExecutionRouteBasisHash({ ...draft, routeBasisHash: "0".repeat(64) }) });
    expect(await accepted(basis, deriveTextExecutionPlan(basis, operationPrompt))).toBe(true);
  });

  it.each([
    ["another type", "on"], ["an unknown setting", { enabled: true, scope: "all" }], ["a switch that is text", { enabled: "true" }],
    ["no time", { ttlSeconds: 0 }], ["more than a day", { ttlSeconds: 86_401 }], ["half a second", { ttlSeconds: 1.5 }]
  ])("refuses a response cache with %s", async (_name, responseCache) => {
    // The hashes fit, so only the setting itself can be the reason.
    const draft = { ...required, responseCache };
    const basis = { ...draft, routeBasisHash: stableJsonHash(draft) };
    const prompt = `${required.presetSystemPrompt}\n\n${operationPrompt}`;
    const promptHash = (await pool.query<{ hash: string }>("SELECT encode(digest(convert_to($1,'UTF8'),'sha256'),'hex') AS hash", [prompt])).rows[0]!.hash;
    const planDraft = { ...basis, prompt, promptHash };
    expect(() => readTextExecutionRouteBasis(basis)).toThrow();
    expect(await accepted(basis, { ...planDraft, planHash: stableJsonHash(planDraft) })).toBe(false);
  });

  it("goes back to the check without the response cache, and forward again", async () => {
    const [up, down] = (await readFile(resolve("database/migrations/0176_text_route_response_cache.sql"), "utf8")).split("-- Down Migration");
    const draft = { ...required, responseCache: { enabled: true } };
    const basis = { ...draft, routeBasisHash: stableJsonHash(draft) };
    const client = await pool.connect();
    const valid = async (route: object) => (await client.query("SELECT valid_text_execution_route_shape($1::jsonb,false) AS valid", [JSON.stringify(route)])).rows[0].valid;
    try {
      await client.query("BEGIN");
      expect(await valid(basis)).toBe(true);
      await client.query(down!);
      expect(await valid(basis)).toBe(false);
      expect(await valid({ ...required, routeBasisHash: stableJsonHash(required) })).toBe(true);
      await client.query(up!);
      expect(await valid(basis)).toBe(true);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
