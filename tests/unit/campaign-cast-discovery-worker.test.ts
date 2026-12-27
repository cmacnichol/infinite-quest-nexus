import { describe, expect, it, vi } from "vitest";
import { runCastDiscoveryOnce, type CastDiscoveryClaim } from "../../packages/application/src/campaign-cast/discovery.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT } from "../../packages/contracts/src/prompt-library.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";

const id = "11111111-1111-4111-8111-111111111111";
const output = { version: 1 as const, characters: [] };
function fixture(checkpoint = false) {
  const scope = { ownerUserId: id, campaignId: id };
  const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "fixture" }, preset: null,
    candidates: [{ modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
    presetSystemPrompt: "", parameters: {}, endpointReference: "fixture", credentialReference: id,
    profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
  const claim: CastDiscoveryClaim = { id, scope, chunkOrdinal: 0, chunkCount: 1, attempt: 1, leaseToken: id,
    output: checkpoint ? output : null, identities: { revision: 0, characters: [], worldVersionId: id, worldCharacters: [] },
    source: buildCastDiscoverySource({ scope, turnId: id, turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration: "Mara waits." }),
    execution: { providerProfileId: id, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) } };
  const repository = { claim: vi.fn(async () => claim as CastDiscoveryClaim | null), checkpoint: vi.fn(async () => true),
    fail: vi.fn(async () => true), publish: vi.fn(async () => "complete" as const) };
  const extractor = { extract: vi.fn(async () => output as unknown) };
  return { claim, repository, extractor };
}

describe("discovery worker application flow", () => {
  it("checkpoints validated extraction before publication", async () => {
    const f = fixture();
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("complete");
    expect(f.repository.checkpoint).toHaveBeenCalledWith(f.claim, output);
    expect(f.extractor.extract.mock.invocationCallOrder[0]).toBeLessThan(f.repository.checkpoint.mock.invocationCallOrder[0]!);
    expect(f.repository.checkpoint.mock.invocationCallOrder[0]).toBeLessThan(f.repository.publish.mock.invocationCallOrder[0]!);
  });
  it("publishes an existing checkpoint without another provider call", async () => {
    const f = fixture(true);
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("complete");
    expect(f.extractor.extract).not.toHaveBeenCalled(); expect(f.repository.checkpoint).not.toHaveBeenCalled();
  });
  it("does no work without an eligible claim", async () => {
    const f = fixture(); f.repository.claim.mockResolvedValue(null);
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("idle");
    expect(f.extractor.extract).not.toHaveBeenCalled();
  });
  it("rejects malformed extraction and records a sanitized failure without publishing", async () => {
    const f = fixture(); f.extractor.extract.mockResolvedValue({ secret: "untrusted" });
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("failed");
    expect(f.repository.fail).toHaveBeenCalledWith(f.claim, "invalid_output");
    expect(f.repository.publish).not.toHaveBeenCalled(); expect(f.repository.checkpoint).not.toHaveBeenCalled();
  });
  it("names the rule and the field that an unusable answer broke, and no story text", async () => {
    const person = (extra: object) => ({ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "canary" }], observations: [], ...extra });
    const claimed = { paragraphId: "p1", quote: "canary", field: "state.location", value: "canary", mode: "canary", speakerCharacterId: null };
    for (const [answer, issues] of [[null, ["not_json"]], [{ version: 1, characters: [person({ observations: [claimed, claimed] })] }, ["invalid_value characters[].observations[].mode"]],
      [{ version: 1, characters: [person({}), person({})] }, ["Duplicate local character keys. (answer)"]], [{ version: 1, characters: [person({ canary: 1, name: " " })] }, ["too_small characters[].name", "unrecognized_keys characters[]"]]] as const) {
      const f = fixture(), refused = vi.fn(); f.extractor.extract.mockResolvedValue(answer);
      expect(await runCastDiscoveryOnce({ ...f, workerId: "worker", refused })).toBe("failed");
      expect(refused.mock.calls).toEqual([[f.claim, issues]]);
    }
    const f = fixture(), refused = vi.fn();
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker", refused })).toBe("complete"); expect(refused).not.toHaveBeenCalled();
  });
  it("ignores an ID that is not one of the campaign's characters, and keeps the rest of the answer", async () => {
    const known = "22222222-2222-4222-8222-222222222222", invented = "33333333-3333-4333-8333-333333333333", cite = { paragraphId: "p1", quote: "Wick waits." };
    const person = (localKey: string, existingCharacterId: string | null, observations: object[] = []) => ({ localKey, name: localKey, aliases: [], existingCharacterId, identityEvidence: [cite], observations });
    const said = (mode: string, speakerCharacterId: string | null) => ({ ...cite, field: "story.role", value: "keeper", mode, speakerCharacterId });
    const answer = (ids: (string | null)[], observations: object[]) => ({ version: 1, characters: ids.map((id, index) => person(`person ${index}`, id, index ? [] : observations)) });
    const f = fixture(), refused = vi.fn();
    f.claim.identities = { ...f.claim.identities, characters: [{ id: known, name: "Mara" }] as never, worldCharacters: [{ entityId: "wc-lamps-1-wick", name: "Wick Farrow", aliases: ["Wick"] }] };
    f.extractor.extract.mockResolvedValue(answer([known, "wc-lamps-1-wick", invented, "null", "", null],
      [said("claim", known), said("fact", null), said("fact", "wc-lamps-1-wick"), said("claim", invented)]));
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker", refused })).toBe("complete"); expect(refused).not.toHaveBeenCalled();
    // What an unknown speaker says stays a claim: only a known speaker or a person can turn it into a fact.
    expect(f.repository.checkpoint).toHaveBeenCalledWith(f.claim, answer([known, null, null, null, null, null],
      [said("claim", known), said("fact", null), said("claim", null), said("claim", null)]));
  });
  it("uses an outfit_v3 answer that repeats a person, has one without a name, or leaves out an ID", async () => {
    const kai = "22222222-2222-4222-8222-222222222222", tom = "33333333-3333-4333-8333-333333333333", gone = "44444444-4444-4444-8444-444444444444", cite = { paragraphId: "p1", quote: "Tom waits." };
    const person = (localKey: string, name: string, existingCharacterId: string | null, item?: string) => ({ localKey, name, aliases: [], existingCharacterId, identityEvidence: [cite], observations: [],
      outfit: { wears: item ? [{ ...cite, item }] : [], tookOff: [], whole: false } });
    const run = async (factPolicy: string | undefined, characters: object[]) => {
      const f = fixture(); f.claim.identities = { ...f.claim.identities, characters: [{ id: kai, name: "Kai" }, { id: tom, name: "Tom" }, { id: gone, name: "Mara", removed: true }] as never };
      f.claim.execution = { ...f.claim.execution, admission: { factPolicy } as never }; f.extractor.extract.mockResolvedValue({ version: 3, characters });
      return { result: await runCastDiscoveryOnce({ ...f, workerId: "worker" }), saved: (f.repository.checkpoint.mock.calls as unknown as [unknown, { characters: unknown[] }][])[0]?.[1].characters };
    };
    expect(await run("outfit_v3", [person("Kai", "Kai", kai, "hat"), person("Kai", "Kai", null), person("role", " ", null), person("Tom", "Tom", null, "robe"), person("Tom", "Wick", null, "cap"), person("Mara", "Mara", null, "gown")]))
      .toEqual({ result: "complete", saved: [person("Kai", "Kai", kai, "hat"), person("Tom", "Tom", tom, "robe"), person("person 3", "Wick", null, "cap"), person("Mara", "Mara", null, "gown")] });
    // Two people of one name in the answer: nobody can tell which one is known.
    expect((await run("outfit_v3", [person("a", "Tom", null, "robe"), person("b", "Tom", null, "cap")])).saved).toEqual([person("a", "Tom", null, "robe"), person("b", "Tom", null, "cap")]);
  });
  it.each([["a list", []], ["a text", "wc-lamps-1-wick"], ["people that are no list", { version: 1, characters: "wc-lamps-1-wick" }], ["a person that is no object", { version: 1, characters: ["wc-lamps-1-wick", null] }],
    ["observations that are no list", { version: 1, characters: [{ existingCharacterId: "x", observations: { speakerCharacterId: "x" } }] }]])("still refuses %s", async (_name, answer) => {
    const f = fixture(), refused = vi.fn(); f.extractor.extract.mockResolvedValue(answer);
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker", refused })).toBe("failed");
    expect(f.repository.fail).toHaveBeenCalledWith(f.claim, "invalid_output"); expect(refused).toHaveBeenCalledTimes(1);
  });
  it("does not publish after losing its checkpoint lease", async () => {
    const f = fixture(); f.repository.checkpoint.mockResolvedValue(false);
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("lost_lease");
    expect(f.repository.publish).not.toHaveBeenCalled();
  });
  it("recovers an uncertain checkpoint commit without turning it into a provider retry", async () => {
    const f = fixture();
    f.repository.checkpoint.mockImplementation(async () => {
      f.claim.output = output;
      throw new Error("connection lost after commit");
    });
    expect(await runCastDiscoveryOnce({ ...f, workerId: "first" })).toBe("checkpoint_failed");
    expect(f.repository.fail).not.toHaveBeenCalled(); expect(f.repository.publish).not.toHaveBeenCalled();
    expect(await runCastDiscoveryOnce({ ...f, workerId: "recovered" })).toBe("complete");
    expect(f.extractor.extract).toHaveBeenCalledTimes(1);
  });
  it("retains a checkpoint after publication failure for a later claim", async () => {
    const f = fixture(true); f.repository.publish.mockRejectedValue(new Error("private diagnostic"));
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("publication_failed");
    expect(f.repository.fail).not.toHaveBeenCalled(); expect(f.extractor.extract).not.toHaveBeenCalled();
  });
  it("sanitizes provider errors and leaves retry policy with the durable repository", async () => {
    const f = fixture(); f.extractor.extract.mockRejectedValue(new Error("private provider output"));
    expect(await runCastDiscoveryOnce({ ...f, workerId: "worker" })).toBe("failed");
    expect(f.repository.fail).toHaveBeenCalledWith(f.claim, "provider_failed");
    expect(f.extractor.extract).toHaveBeenCalledTimes(1);
  });
});
