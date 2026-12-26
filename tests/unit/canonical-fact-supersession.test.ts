import { describe, expect, it, vi } from "vitest";
import { authorizeFactSupersessions } from "../../packages/database/src/canonical-fact-supersession.js";
import type { DatabaseClient } from "../../packages/database/src/pool.js";

const scope = {
  ownerUserId: "00000000-0000-4000-8000-000000000001",
  campaignId: "00000000-0000-4000-8000-000000000002",
  worldVersionId: "00000000-0000-4000-8000-000000000003",
  baseTurnNumber: 4
};
const lamp = "aaaaaaaa-0000-4000-8000-000000000001", bell = "aaaaaaaa-0000-4000-8000-000000000002";
const unknown = "bbbbbbbb-0000-4000-8000-000000000001", otherUnknown = "bbbbbbbb-0000-4000-8000-000000000002";

/** Answers both lookups like PostgreSQL: UUIDs compare without regard to letter case. */
function clientWith(facts: Readonly<Record<string, "active" | "inactive">>) {
  const query = vi.fn(async (statement: string, parameters: readonly unknown[]) => {
    const locksActiveFacts = statement.includes("FOR UPDATE");
    const ids = (parameters[locksActiveFacts ? 3 : 2] as string[]).map((id) => id.toLowerCase());
    return { rows: ids.filter((id) => locksActiveFacts ? facts[id] === "active" : facts[id]).map((id) => ({ id })) };
  });
  return { query, client: { query } as unknown as DatabaseClient };
}

const update = (content: string, ...ids: string[]) => ({ content, supersedes_fact_ids: ids });

describe("authorizeFactSupersessions", () => {
  it("leaves out one unknown ID among valid ones and keeps every update", async () => {
    const { client } = clientWith({ [lamp]: "active", [bell]: "active" });
    await expect(authorizeFactSupersessions(client, scope, {
      updates: [update("The lamp is dark.", lamp, unknown), update("The bell is cracked.", bell)], sentFactIds: [lamp, bell]
    })).resolves.toEqual({
      updates: [update("The lamp is dark.", lamp), update("The bell is cracked.", bell)],
      requestedFactIdCount: 3, ignoredFactIdCount: 1
    });
  });

  it("turns updates with only unknown IDs into plain additions and counts a repeated ID once", async () => {
    const { client } = clientWith({ [lamp]: "active" });
    await expect(authorizeFactSupersessions(client, scope, {
      updates: [update("The lamp is dark.", unknown, otherUnknown), update("The bell is cracked.", unknown)], sentFactIds: [lamp]
    })).resolves.toEqual({
      updates: [update("The lamp is dark."), update("The bell is cracked.")], requestedFactIdCount: 2, ignoredFactIdCount: 2
    });
  });

  it("looks an unsent ID up only in the campaign of the turn", async () => {
    const { client, query } = clientWith({});
    await authorizeFactSupersessions(client, scope, { updates: [update("The lamp is dark.", unknown)], sentFactIds: [] });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![0]).toContain("owner_user_id=$1 AND campaign_id=$2");
    expect(query.mock.calls[0]![1]).toEqual([scope.ownerUserId, scope.campaignId, [unknown]]);
  });

  it.each([
    ["a sent fact that is no longer active", { [lamp]: "inactive" }, [lamp], [lamp]],
    ["a sent ID outside this campaign", {}, [lamp], [lamp]],
    ["an inactive fact beside an unknown ID", { [lamp]: "inactive" }, [lamp, unknown], [lamp]],
    ["an active fact that was not sent", { [lamp]: "active", [bell]: "active" }, [bell], [lamp]],
    ["an unsent fact beside an unknown ID", { [lamp]: "active", [bell]: "active" }, [unknown, bell], [lamp]],
    ["a real fact written in capitals", { [lamp]: "active" }, [lamp.toUpperCase()], [lamp]],
    ["an unknown ID when the sent IDs are not recorded", {}, [unknown], undefined]
  ] as const)("refuses %s", async (_label, facts, ids, sentFactIds) => {
    const { client } = clientWith(facts);
    await expect(authorizeFactSupersessions(client, scope, { updates: [update("The lamp is dark.", ...ids)], sentFactIds }))
      .rejects.toMatchObject({ code: "invalid_fact_supersession" });
  });

  it("asks the database nothing when no update names a fact", async () => {
    const { client, query } = clientWith({});
    const updates = [update("The lamp is dark.")];
    await expect(authorizeFactSupersessions(client, scope, { updates, sentFactIds: undefined }))
      .resolves.toEqual({ updates, requestedFactIdCount: 0, ignoredFactIdCount: 0 });
    expect(query).not.toHaveBeenCalled();
  });
});
