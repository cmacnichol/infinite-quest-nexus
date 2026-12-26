import { describe, expect, it, vi } from "vitest";
import { CampaignCastError } from "../../packages/application/src/campaign-cast/ports.js";
import { CAST_TRACKING_PROBLEM_COPY, castTrackingProblemSchema } from "../../packages/contracts/src/campaign-cast-automatic.js";
import { openAiOutputSchemaVersions } from "../../packages/contracts/src/provider-output-schema.js";
import { ProviderHttpError } from "../../packages/story-engine/src/provider-http.js";
import { PreparedResponseContractError, SCHEMA_NOT_ENFORCED_CODE } from "../../packages/story-engine/src/provider-response-format.js";
import type { StoredTextModelCheck, TextModelCheckOutcome, TextModelCheckRepository } from "../../packages/database/src/text-model-check-repository.js";
import { castCheckInput, castCheckResponse, checkCastModel, compatibleOutputSchemaVersions, isCastCheckAnswer } from "../../services/runtime/src/cast-model-check.js";
import { castCheckRetrySeconds, castTrackingLogFields, castTrackingUnavailable, CastTrackingUnavailableError, createCastModelVerification } from "../../services/runtime/src/cast-model-verification.js";
import { ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z"), OWNER = "10000000-0000-4000-8000-000000000001";
type Request = { input: string; maxOutputTokens?: number; responseContract: { schemaVersion: string; schemaHash: string } };
type Reply = { content?: unknown; model?: string; finishReason?: string; outputLimited?: boolean; outputTokens?: number; schemaNotEnforced?: boolean } | Error;

function execution(providerType: string, reply: (request: Request, count: number) => Reply, changes: Record<string, unknown> = {}) {
  const requests: Request[] = [], options: { requestTimeoutMs?: number; temperature?: number }[] = [];
  const value = {
    id: "20000000-0000-4000-8000-000000000001", providerType, providerRole: "text", model: "tracker", endpointIdentity: `sha256:${"e".repeat(64)}`, configuration: {}, contextWindowTokens: 32768,
    maxOutputTokens: 2048, requestTimeoutMs: 60_000, authorityRevision: "one", ...changes,
    async execute(request: Request, override: { requestTimeoutMs?: number; temperature?: number }) {
      requests.push(request); options.push(override);
      const answer = reply(request, requests.length);
      if (answer instanceof Error) throw answer;
      return { content: typeof answer.content === "string" ? answer.content : JSON.stringify(answer.content), returnedModel: answer.model ?? "tracker",
        finishReason: answer.finishReason ?? (providerType === "openai" ? "completed" : "stop"), outputLimited: answer.outputLimited === true, usage: { outputTokens: answer.outputTokens ?? 0 }, ...(answer.schemaNotEnforced ? { schemaNotEnforced: true } : {}) };
    }
  } as unknown as RuntimeTextExecution;
  return { value, requests, options };
}
const formOf = (request: Request) => Number(/"version":(\d)/u.exec(request.input)![1]) as 1 | 2 | 3;
const right = (request: Request): Reply => ({ content: castCheckResponse(formOf(request)) });
const wrong: Reply = { content: { version: 2, characters: [] } };
const check = (fake: ReturnType<typeof execution>) => checkCastModel(fake.value, () => new Date(NOW));
const http = (statusCode: number, schemaRejected = false) => Object.assign(new ProviderHttpError(statusCode, null, "Refused"), { schemaRejected });

describe("the test request that shows whether a model can track characters", () => {
  it.each(["openai", "openai_compatible"])("gives evidence for 30 days after one exact answer from %s", async providerType => {
    const fake = execution(providerType, right), result = await check(fake);
    expect(result.problem).toBeNull();
    expect(result.records).toEqual([expect.objectContaining({ version: 2, providerType, model: "tracker", operation: "cast_discovery", streaming: false,
      schemaHash: fake.requests[0]!.responseContract.schemaHash, verifiedAt: "2026-12-23T12:00:00.000Z", expiresAt: "2027-01-22T12:00:00.000Z", visibleAnswer: true, castEvidence: true })]);
    expect(fake.requests).toHaveLength(1);
    expect(formOf(fake.requests[0]!)).toBe(3);
    // A server may load the model first, so the profile's own short limit does not apply.
    expect(fake.options[0]).toEqual({ temperature: 0, requestTimeoutMs: 300_000 });
  });
  it("asks once more after a wrong answer, then for the older forms", async () => {
    const second = execution("openai_compatible", (request, count) => count === 1 ? wrong : right(request));
    expect(await check(second)).toMatchObject({ problem: null });
    expect(second.requests.map(formOf)).toEqual([3, 3]);
    const older = execution("openai_compatible", request => formOf(request) !== 1 ? wrong : right(request));
    expect(await check(older)).toMatchObject({ problem: null });
    expect(older.requests.map(formOf)).toEqual([3, 3, 2, 2, 1]);
    const never = execution("openai_compatible", () => wrong);
    expect(await check(never)).toEqual({ records: [], problem: "invalid_answer" });
    expect(never.requests).toHaveLength(6);
  });
  it("tries another form of the schema only when the server refuses the first", async () => {
    const versions = compatibleOutputSchemaVersions("cast_discovery", "cast-discovery-v3").map(schema => schema.version);
    expect(versions.length).toBeGreaterThan(1);
    const fake = execution("openai_compatible", (request, count) => count === 1 ? http(400, true) : right(request));
    expect(await check(fake)).toMatchObject({ problem: null });
    expect(fake.requests.map(request => request.responseContract.schemaVersion)).toEqual(versions.slice(0, 2));
    expect(await check(execution("openai_compatible", () => http(400, true)))).toEqual({ records: [], problem: "schema_rejected" });
  });
  it("gives no evidence for an answer the server did not hold to the form, and tries the next form", async () => {
    const unenforced = new PreparedResponseContractError(Object.assign(new Error("x"), { code: SCHEMA_NOT_ENFORCED_CODE }), { body: "{}", payloadHash: "0" });
    for (const first of [() => unenforced, (request: Request) => ({ ...right(request), schemaNotEnforced: true })]) {
      const versions = compatibleOutputSchemaVersions("cast_discovery", "cast-discovery-v3").map(schema => schema.version);
      const fake = execution("openai_compatible", (request, count) => count === 1 ? first(request) : right(request));
      expect((await check(fake)).records).toEqual([expect.objectContaining({ schemaHash: fake.requests[1]!.responseContract.schemaHash })]);
      expect(fake.requests.map(request => request.responseContract.schemaVersion)).toEqual(versions.slice(0, 2));
      expect(await check(execution("openai_compatible", first))).toEqual({ records: [], problem: "schema_not_enforced" });
    }
  });
  it.each([
    ["a rejected key", http(401), "provider_refused"], ["a busy server", http(429), "provider_unreachable"], ["a broken server", http(503), "provider_unreachable"],
    ["a host name nobody knows", new ProviderDestinationNotAllowedError("dns"), "provider_unreachable"], ["an address that is not allowed", new ProviderDestinationNotAllowedError("address"), "provider_not_allowed"],
    ["an error nobody expected", new Error("boom"), "unexpected"],
    ["a wrapped rejection", new PreparedResponseContractError(http(401), { body: "{}", payloadHash: "0" }), "provider_refused"]
  ] as const)("stops at once after %s", async (_name, error, problem) => {
    const fake = execution("openai_compatible", () => error);
    expect(await check(fake)).toEqual({ records: [], problem });
    expect(fake.requests).toHaveLength(1);
  });
  it("counts content that breaks the form as a wrong answer", async () => {
    const fake = execution("openai", () => new PreparedResponseContractError(new Error("The strict response violates its wire or original schema."), { body: "{}", payloadHash: "0" }));
    expect(await check(fake)).toEqual({ records: [], problem: "invalid_answer" });
    expect(fake.requests.length).toBeGreaterThan(1);
    expect(fake.requests.every(request => openAiOutputSchemaVersions("cast_discovery").some(schema => schema.version === request.responseContract.schemaVersion))).toBe(true);
  });
  it("names an answer under another model, and one that hit the output limit", async () => {
    expect(await check(execution("openai_compatible", request => ({ ...right(request), model: "other" })))).toEqual({ records: [], problem: "model_mismatch" });
    expect(await check(execution("openai_compatible", request => ({ ...right(request), outputLimited: true, finishReason: "length" })))).toEqual({ records: [], problem: "output_limit" });
  });
  it("asks once more when the model kept writing until its limit, and names that fault when it always does", async () => {
    const runaway: Reply = { content: '{"version":3,"},"', outputLimited: true, outputTokens: 4096, finishReason: "length" };
    const once = execution("openai_compatible", (request, count) => count === 1 ? runaway : right(request));
    expect(await check(once)).toMatchObject({ problem: null });
    expect(once.requests.map(formOf)).toEqual([3, 3]);
    expect(await check(execution("openai_compatible", () => runaway))).toEqual({ records: [], problem: "runaway_output" });
  });
  it("gives the test request the limit of a tracking request", async () => {
    const local = execution("openai_compatible", right), hosted = execution("openai", right);
    await check(local); await check(hosted);
    expect(local.requests[0]!.maxOutputTokens).toBe(4096);
    expect(hosted.requests[0]).not.toHaveProperty("maxOutputTokens");
  });
  it("sends nothing to a provider it cannot judge", async () => {
    const routed = execution("openrouter", right), other = execution("lmstudio", right);
    expect(await check(routed)).toEqual({ records: [], problem: "manual_check_required" });
    expect(await check(other)).toEqual({ records: [], problem: "provider_unsupported" });
    expect([...routed.requests, ...other.requests]).toHaveLength(0);
  });
  it("accepts only the exact answer", () => {
    for (const version of [1, 2, 3] as const) expect(isCastCheckAnswer(castCheckResponse(version))).toBe(true);
    const undressed = castCheckResponse(3); undressed.characters[0]!.clothing!.wears = [];
    expect(isCastCheckAnswer(undressed)).toBe(false);
    const changed = castCheckResponse(2); changed.characters[0]!.identityEvidence = [{ paragraphId: "p1", quote: "Mira is missing" }];
    for (const value of [changed, { ...castCheckResponse(2), characters: [] }, null, "text"]) expect(isCastCheckAnswer(value)).toBe(false);
    expect(castCheckInput()).toContain("Mira is missing.");
  });
});

describe("what is known about a model", () => {
  /** Stands for the table: one row per profile, overwritten when the settings change. */
  function store() {
    let row: (StoredTextModelCheck & { key: string }) | null = null;
    const finished: TextModelCheckOutcome[] = [];
    const checks: TextModelCheckRepository = {
      read: async subject => row?.key === subject.checkKey ? row : null,
      claim: async subject => { row = { key: subject.checkKey, status: "running", records: [], failureCode: null, failures: row?.key === subject.checkKey ? row.failures : 0,
        retryAt: null, leaseExpiresAt: new Date(NOW + 60_000), checkedAt: null }; return "token"; },
      renew: async () => undefined, countRunaway: async () => undefined,
      finish: async (subject, _token, outcome) => { finished.push(outcome); row = { key: subject.checkKey, status: outcome.status, records: outcome.status === "passed" ? outcome.records : [],
        failureCode: outcome.status === "failed" ? outcome.failureCode : null, failures: outcome.status === "failed" ? (row?.failures ?? 0) + 1 : 0,
        retryAt: outcome.status === "failed" ? new Date(NOW + outcome.retryAfterSeconds * 1000) : null, leaseExpiresAt: null, checkedAt: new Date(NOW) }; return true; }
    };
    return { checks, finished };
  }
  const evidence = async (fake: ReturnType<typeof execution>) => (await check(fake)).records;

  it("sends no request for new turns, says a model is unknown, and knows it after one check", async () => {
    const { checks } = store(), fake = execution("openai_compatible", right), verification = createCastModelVerification({ checks, now: () => NOW });
    await expect(verification.capabilities(OWNER, fake.value, "stored")).rejects.toMatchObject({ code: "cast_discovery_unavailable", problem: "check_running" });
    expect(fake.requests).toHaveLength(0);
    await verification.capabilities(OWNER, fake.value, "check");
    await verification.capabilities(OWNER, fake.value, "stored");
    await verification.capabilities(OWNER, fake.value, "recheck");
    expect(fake.requests).toHaveLength(1);
  });
  it("waits after a failed check unless the player asks, and longer each time", async () => {
    const { checks, finished } = store(), fake = execution("openai_compatible", () => wrong), verification = createCastModelVerification({ checks, now: () => NOW });
    for (const mode of ["check", "check", "stored"] as const) await expect(verification.capabilities(OWNER, fake.value, mode)).rejects.toMatchObject({ problem: "invalid_answer" });
    expect(finished).toHaveLength(1);
    await expect(verification.capabilities(OWNER, fake.value, "recheck")).rejects.toBeInstanceOf(CastTrackingUnavailableError);
    expect(finished.map(outcome => outcome.status === "failed" && outcome.retryAfterSeconds)).toEqual([1800, 3600]);
    expect(castCheckRetrySeconds("invalid_answer", 20)).toBe(86_400);
    for (const problem of ["provider_unreachable", "provider_not_allowed"] as const) expect([0, 1, 20].map(failures => castCheckRetrySeconds(problem, failures))).toEqual([120, 240, 3600]);
  });
  it("asks again when the evidence has run out or the profile changed", async () => {
    const { checks } = store(); let now = NOW;
    const probe = vi.fn(checkCastModel), verification = createCastModelVerification({ checks, now: () => now, check: probe });
    const same = execution("openai_compatible", right);
    await verification.capabilities(OWNER, same.value, "check");
    now += 31 * 86_400_000;
    await expect(verification.capabilities(OWNER, same.value, "stored")).rejects.toMatchObject({ problem: "check_running" });
    await verification.capabilities(OWNER, same.value, "check");
    await verification.capabilities(OWNER, execution("openai_compatible", right, { authorityRevision: "two" }).value, "check");
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it("keeps to the operator's evidence, and refuses what no check can help", async () => {
    const fake = execution("openai_compatible", right), records = await evidence(fake), { checks } = store();
    await createCastModelVerification({ checks, records, now: () => NOW }).capabilities(OWNER, fake.value, "stored");
    expect(fake.requests).toHaveLength(1);
    const verification = createCastModelVerification({ checks, now: () => NOW });
    await expect(verification.capabilities(OWNER, execution("lmstudio", right).value, "check")).rejects.toMatchObject({ problem: "provider_unsupported" });
    await expect(verification.capabilities(OWNER, execution("openai_compatible", right, { providerRole: "image" }).value, "check")).rejects.toMatchObject({ problem: "provider_unsupported" });
    await expect(verification.capabilities(OWNER, execution("openai_compatible", right, { model: "" }).value, "check")).rejects.toMatchObject({ problem: "model_unnamed" });
  });
  it("stores a check that broke off, without its message", async () => {
    const { checks, finished } = store(), fake = execution("openai_compatible", right);
    await expect(createCastModelVerification({ checks, now: () => NOW, check: async () => { throw new Error("secret text"); } }).capabilities(OWNER, fake.value, "check")).rejects.toMatchObject({ problem: "unexpected" });
    expect(JSON.stringify(finished)).not.toContain("secret");
  });
});

describe("why character tracking cannot run", () => {
  it.each([
    [{ code: "cast_tracking_provider_unavailable" }, "provider_missing"], [{ code: "response_contract_unverified" }, "manual_check_required"],
    [{ code: "required_response_schema_incompatible" }, "schema_rejected"], [{ code: "context_window_too_small" }, "context_too_small"],
    [{ statusCode: 404 }, "provider_missing"], [{ statusCode: 502 }, "provider_unreachable"], [{}, "unexpected"]
  ])("turns %j into %s, with words for the player", (fields, problem) => {
    const error = castTrackingUnavailable(Object.assign(new Error("internal text"), fields));
    expect(error).toBeInstanceOf(CampaignCastError);
    expect(error).toMatchObject({ code: "cast_discovery_unavailable", problem, explanation: CAST_TRACKING_PROBLEM_COPY[problem as "unexpected"] });
    expect(castTrackingUnavailable(error)).toBe(error);
    expect(JSON.stringify(castTrackingLogFields(error))).not.toContain("internal text");
  });
  it("has words for every reason", () => {
    for (const problem of castTrackingProblemSchema.options) expect(CAST_TRACKING_PROBLEM_COPY[problem]).toMatch(/\.$/u);
  });
});
