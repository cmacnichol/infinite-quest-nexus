import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCastEvidenceSources, evidenceIsCurrent } from "../../packages/database/src/campaign-cast-repository.js";

const narration = "The lantern swung as Ada crossed the bridge.";
const scope = { ownerUserId: "00000000-0000-4000-8000-000000000001", campaignId: "00000000-0000-4000-8000-000000000002" };
const campaign = { active_turn_number: 5 } as never;
const evidence = (turnId: string, quote: string) => ({ kind: "turn", turnId, turnNumber: 3, narrationRevision: 0,
  sourceHash: createHash("sha256").update(narration).digest("hex"), quote, invalidated: false }) as never;

function fakeClient() {
  const queries: unknown[][] = [];
  return { queries, client: { async query(_sql: string, values: unknown[]) {
    queries.push(values);
    return { rows: [{ turn_number: 3, correction_revision: 0, effective_narration: narration }] };
  } } as never };
}

describe("cast evidence sources", () => {
  it("reads each turn once per projection however many facts cite it", async () => {
    const { client, queries } = fakeClient(), sources = createCastEvidenceSources();
    const results = [];
    for (const quote of ["Ada", "the bridge", "lantern", "Ada crossed"]) results.push(await evidenceIsCurrent(client, scope as never, campaign, evidence("turn-a", quote), sources));
    results.push(await evidenceIsCurrent(client, scope as never, campaign, evidence("turn-b", "Ada"), sources));
    expect(results).toEqual([true, true, true, true, true]);
    expect(queries.map((values) => values[0])).toEqual(["turn-a", "turn-b"]);
  });

  it("still rejects evidence whose quote or hash no longer matches the cached turn", async () => {
    const { client } = fakeClient(), sources = createCastEvidenceSources();
    expect(await evidenceIsCurrent(client, scope as never, campaign, evidence("turn-a", "Ada"), sources)).toBe(true);
    expect(await evidenceIsCurrent(client, scope as never, campaign, evidence("turn-a", "a dragon"), sources)).toBe(false);
    expect(await evidenceIsCurrent(client, scope as never, campaign, { ...(evidence("turn-a", "Ada") as object), sourceHash: "stale" } as never, sources)).toBe(false);
  });
});
