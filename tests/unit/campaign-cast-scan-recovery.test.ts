import { describe, expect, it } from "vitest";
import { castScanDeadlineText, castScanErrorMessage, castScanRecovery, castTrackingOffMessage } from "../../apps/web/src/campaign-cast-scan-panel.js";

for (const recovery of [castScanRecovery]) describe("cast scan recovery", () => {
  const status = { enabled: true, activeTurnNumber: 12, coverageStartTurn: 5, trackedThroughTurn: 8, state: "failed" as const,
    unresolvedCount: 0, firstGap: { turnNumber: 9, jobId: null, status: "failed" as const, diagnosticCode: "provider_timeout" as const } };
  it("recommends the missing gap through the current boundary without including completed turns", () => {
    expect(recovery(status, 12)).toMatchObject({ fromTurn: 9, throughTurn: 12, diagnostic: "The text provider timed out." });
  });
  it("recommends earlier history when current coverage is complete", () => {
    expect(recovery({ ...status, trackedThroughTurn: 12, firstGap: null, state: "complete" }, 12)).toMatchObject({ fromTurn: 1, throughTurn: 4 });
  });
  it("does not recommend a scan when everything is tracked", () => {
    expect(recovery({ ...status, coverageStartTurn: 1, trackedThroughTurn: 12, firstGap: null, state: "complete" }, 12).fromTurn).toBeNull();
  });
  it("distinguishes an oversized turn from a provider failure", () => {
    expect(recovery({ ...status, firstGap: { ...status.firstGap, diagnosticCode: "source_requires_manual_scan" } }, 12).diagnostic).toContain("manual");
    expect(recovery({ ...status, firstGap: { ...status.firstGap, diagnosticCode: "runaway_output" } }, 12).diagnostic).toContain("Choose another model");
  });
});

for (const message of [castScanErrorMessage]) describe("cast scan error copy", () => {
  it("names an Off campaign instead of reporting a conflict", () => {
    expect(message(Object.assign(new Error("Conflict"), { statusCode: 409, domainCode: "campaign_tracking_off" })))
      .toEqual({ text: "Character tracking is Off for this campaign.", conflict: false });
  });
  it("shows the server's reason when a scan cannot start", () => {
    const failure = Object.assign(new Error("The provider did not answer."), { statusCode: 503, domainCode: "cast_discovery_unavailable" });
    expect(message(failure, "admission")).toMatchObject({ conflict: false, discardPreview: true, text: "The scan cannot start. The provider did not answer." });
    expect(message(failure)).toEqual({ conflict: false, text: "Could not update the scan. The provider did not answer." });
    expect(message({ domainCode: "cast_discovery_disabled" }, "admission").discardPreview).toBe(true);
    expect(message({ domainCode: "campaign_tracking_off" }, "admission").discardPreview).toBe(true);
  });
  it("keeps the conflict and generic copy", () => {
    expect(message(Object.assign(new Error("Changed"), { statusCode: 409, domainCode: "cast_revision_conflict" })))
      .toEqual({ text: "The story or cast changed. Refresh scan before trying again.", conflict: true });
    expect(message(new Error("Boom"))).toEqual({ text: "Could not update the scan. Boom", conflict: false });
  });
});

for (const trackingOff of [castTrackingOffMessage]) describe("per-turn retry copy for an Off campaign", () => {
  it("names an Off campaign and leaves other failures to the caller", () => {
    expect(trackingOff(Object.assign(new Error("Conflict"), { statusCode: 409, domainCode: "campaign_tracking_off" }))).toBe("Character tracking is Off for this campaign.");
    expect(trackingOff(Object.assign(new Error("Changed"), { statusCode: 409, domainCode: "cast_revision_conflict" }))).toBeNull();
    expect(trackingOff(new Error("Boom"))).toBeNull();
  });
});

describe("scan request deadline", () => {
  it("is shown in minutes, and left out when an older server does not report it", () => {
    expect(castScanDeadlineText(300_000)).toBe("Each request may run for up to 5 minutes.");
    expect(castScanDeadlineText(60_000)).toBe("Each request may run for up to 1 minute.");
    expect(castScanDeadlineText(1_230_000)).toBe("Each request may run for up to 20.5 minutes.");
    expect(castScanDeadlineText(undefined)).toBeNull();
  });
});
