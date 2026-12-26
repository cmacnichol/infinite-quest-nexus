import { describe, expect, it } from "vitest";
import type { CastCharacter, CastDiscoveryStatus } from "@infinite-quest/contracts";
import { castActivityText, castRosterRow, characterProvenanceLabel, trackingSummary } from "../../packages/client-core/src/index.js";

const person = (changes: Partial<CastCharacter> = {}): CastCharacter => ({ id: "id", name: "Name", aliases: [], origin: { kind: "manual" } as CastCharacter["origin"], profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 4, lastMentionedTurn: null, ...changes });
const origin = (kind: string) => ({ kind } as CastCharacter["origin"]);
const status = (changes: Partial<CastDiscoveryStatus> = {}): CastDiscoveryStatus => ({ enabled: true, activeTurnNumber: 8, coverageStartTurn: null, trackedThroughTurn: null, state: "complete", unresolvedCount: 0, firstGap: null, ...changes });

describe("cast roster presentation", () => {
  it("labels each origin", () => {
    expect(["protagonist", "world", "discovered", "manual"].map(kind => characterProvenanceLabel({ origin: origin(kind) }))).toEqual(["Starting character", "From world", "Discovered", "Added by you"]);
  });
  it("orders badges with counts", () => {
    expect(castRosterRow(person({ origin: origin("protagonist"), pinned: true, ignored: true, removed: true }), { review: true, reviewCount: 3, conflict: true, conflictCount: 1 }).badges.map(b => b.label)).toEqual(["Started as", "Pinned", "Ignored", "Removed", "Needs review (3)", "Conflict (1)"]);
  });
  it("truncates a role to at most 120 code points including the ellipsis", () => {
    const summary = castRosterRow(person({ profile: { "story.role": "🜂".repeat(130) } })).summary;
    expect(Array.from(summary)).toHaveLength(120); expect(summary.endsWith("…")).toBe(true);
  });
  it("reports the later observed or mentioned turn", () => {
    expect(castRosterRow(person({ lastMentionedTurn: 9 })).lastSeen).toBe("Last seen turn 9");
    expect(castRosterRow(person()).lastSeen).toBe("Last seen turn 4");
  });
  it("does not report a stale last-seen turn for the main character, who is in every turn", () => {
    const main = person({ origin: origin("protagonist"), lastObservedTurn: 0, lastMentionedTurn: 111 });
    expect(castRosterRow(main).lastSeen).toBe("In every turn");
    expect(castActivityText(main)).toBe("Starting character, in every turn");
    expect(castActivityText(person({ lastMentionedTurn: 9 }))).toBe("Last observed turn 4 · Last mentioned turn 9");
    expect(castActivityText(person())).toBe("Last observed turn 4");
  });
  it("summarises tracking states and review counts", () => {
    expect(trackingSummary(null)).toEqual({ tone: "warning", headline: "Character tracking status is unavailable. Saved characters are still available.", details: [] });
    expect(trackingSummary(status({ coverageStartTurn: 2, trackedThroughTurn: 8 }))).toEqual({ tone: "ok", headline: "Character tracking is up to date.", details: ["Tracked turns 2–8. Earlier turns are not included."] });
    expect(trackingSummary(status({ coverageStartTurn: 1, trackedThroughTurn: 8 })).details).toEqual(["Tracked turns 1–8."]);
    expect(trackingSummary(status({ state: "failed" }))).toMatchObject({ tone: "warning", headline: "1 turn couldn’t be tracked. Later turns are still tracked, and your story is saved." });
    const jobs = (failed: number) => ({ queued: 0, runningTurn: null, retryWait: 0, failed, complete: 4 });
    expect(trackingSummary(status({ state: "failed", automaticJobs: jobs(3) })).headline).toBe("3 turns couldn’t be tracked. Later turns are still tracked, and your story is saved.");
    expect(trackingSummary(status({ state: "catching_up", automaticJobs: jobs(2) })).details).toContain("2 turns couldn’t be tracked.");
    expect(trackingSummary(status({ state: "catching_up", automaticJobs: jobs(0) })).details).toEqual([]);
    expect(trackingSummary(status({ state: "catching_up", unresolvedCount: 1 })).details).toContain("1 character match needs review.");
    expect(trackingSummary(status({ unresolvedCount: 2 })).details).toContain("2 character matches need review.");
    expect(trackingSummary(status({ runawayModel: { model: "small-model", answers: 3 } }))).toEqual({ tone: "warning", headline: "Character tracking is up to date.",
      details: ["small-model kept writing without a usable answer 3 times lately. This makes tracking slow. Choose another model for character tracking."] });
    const all = { proposed: 9, recorded: 4, held: 2, dropped: 3 }, none = { proposed: 0, recorded: 0, held: 0, dropped: 0 };
    expect(trackingSummary(status({ recentFacts: { fromTurn: 2, throughTurn: 8, all, clothing: { proposed: 3, recorded: 1, held: 0, dropped: 2 } } })).details).toEqual([
      "Facts found in turns 2–8: 9. Recorded: 4. Held for review: 2. Not used: 3.", "Changes of clothes found: 3. Recorded: 1."]);
    expect(trackingSummary(status({ recentFacts: { fromTurn: 8, throughTurn: 8, all, clothing: none } })).details).toEqual(["Facts found in turn 8: 9. Recorded: 4. Held for review: 2. Not used: 3."]);
  });
});
