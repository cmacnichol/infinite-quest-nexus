import { projectAuthoringFailure as projectDomainFailure } from "../../packages/domain/src/authoring-output.js";
import { describe, expect, it } from "vitest";
import { authoringFailureText, parseAuthoringFailure, stoppedJobText, stoppedStages } from "../../apps/web-next/src/authoring-errors.js";
import { authoringFailureCodeSchema, type AuthoringFailure, type AuthoringJobView } from "../../packages/contracts/src/authoring.js";

describe("authoring error presentation", () => {
  it("keeps the validated character issue and correlation identifier", () => {
    const failure = parseAuthoringFailure({
      code: "invalid_authoring_output", stage: "character", retryable: true,
      issues: [{ path: "profile.story.background", code: "missing", message: "Character background is required." }],
      correlationId: "fixture-correlation"
    });
    expect(failure).not.toBeNull();
    const message = authoringFailureText(failure!);
    expect(message).toContain("background");
    expect(message).toContain("fixture-correlation");
  });

  it("projects schema-valid provider issue text to a closed authoring message", () => {
    const marker = "PRIVATE_PROVIDER_URL=https://provider.example/v1?key=secret";
    const failure = parseAuthoringFailure({
      code: "invalid_authoring_output", stage: "character", retryable: true,
      issues: [{ path: `profile.story.background.${marker}`, code: marker, message: marker }]
    });

    expect(failure).not.toBeNull();
    const message = authoringFailureText(failure!);
    expect(message).toContain("Generated character profile is incomplete or contains mechanics language.");
    expect(JSON.stringify({ failure, message })).not.toContain(marker);
  });
});

it.each(["Generated fictional content contains mechanics language.", "Organizer evidence does not support a populated profile field.", "Generated character ID must match the supplied seed."])("preserves trusted reason through domain and browser: %s", (message) => {
  const projected = projectDomainFailure({ code: "invalid_authoring_output", stage: "character", retryable: true, issues: [{ path: "profile.story.role", code: "custom", message }] });
  expect(parseAuthoringFailure(projected)?.issues[0]?.message).toBe(message);
});
it.each([["character", "generatedCharacter"], ["organizer", "profile"]] as const)("uses %s stage fallback across boundaries", (stage, expected) => {
  const projected = projectDomainFailure({ code: "invalid_authoring_output", stage, retryable: true, issues: [{ path: "SYNTHETIC_SECRET", code: "custom", message: "SYNTHETIC_SECRET" }] });
  expect(parseAuthoringFailure(projected)?.issues[0]?.path).toBe(expected);
});

describe("why a saved job stopped", () => {
  type Stage = AuthoringJobView["stages"][number];
  const stage = (code: AuthoringFailure["code"], { issue, ...changes }: Partial<Stage> & { issue?: string } = {}): Stage => ({
    id: `${changes.key ?? "world"}-${changes.generation ?? 1}`, key: "world", generation: 1, status: "recoverable", attemptCount: 1,
    failure: { code, stage: "world", retryable: true, issues: issue ? [{ path: "", code: issue, message: "PRIVATE_PROVIDER_TEXT" }] : [] }, ...changes
  });
  const text = (stages: Stage[], status: AuthoringJobView["status"] = "recoverable") => stoppedJobText({ status, stages });

  it.each([
    ["authoring_provider_unavailable", /not available, or its profile was changed.*Settings, then choose Retry\..*start a new proposal instead\.$/u, /not available.*Settings, then start a new proposal\.$/u],
    ["authoring_provider_timeout", /took too long to answer\. Choose Retry to try again\.$/u, /took too long to answer\. Start a new proposal\.$/u],
    ["authoring_provider_rejected", /refused the request.*Settings, then choose Retry\./u, /refused the request.*Settings, then start a new proposal\.$/u],
    ["authoring_output_limit", /answer of the text model was too long\. Choose Retry, or raise Maximum output/u, /too long\. Start a new proposal\.$/u],
    ["authoring_retry_exhausted", /started several times and gave no result\. Choose Retry/u, /gave no result\. Start a new proposal\.$/u],
    // The next try would send the same request, so Retry is not the advice even while its button is there.
    ["authoring_context_exceeded", /^(?!.*Retry).*request was too long.*new proposal with a shorter text/u, /new proposal with a shorter text/u],
    ["source_requires_larger_context", /^(?!.*Retry).*more parts than one import can have.*larger context window/u, /larger context window/u],
    ["source_coverage_incomplete", /^(?!.*Retry).*without leaving text out\. Start a new proposal\.$/u, /leaving text out\. Start a new proposal\.$/u],
    ["source_evidence_invalid", /^(?!.*Retry).*another version of the application\. Start a new proposal\.$/u, /another version.*Start a new proposal\.$/u],
    ["source_review_conflict", /^(?!.*Retry).*fact selections are no longer valid\. Start a new proposal\.$/u, /no longer valid.*Start a new proposal\.$/u]
  ] as const)("explains %s for a job that can go on and for one that ended", (code, open, ended) => {
    expect(text([stage(code)])).toMatch(open);
    expect(text([stage(code, { status: "failed" })], "failed")).toMatch(ended);
    expect(text([stage(code, { status: "failed" })], "failed")).not.toContain("Retry");
  });

  it.each([
    ["source:plan", "failed", /not have enough room for a story import\. Start a new proposal.*larger context window, or lower Maximum output/u],
    ["source:synthesis", "recoverable", /accepted facts are too long.*\. Accept fewer facts, save the selections, then generate the world draft again\./u],
    ["source:character:source-fact:1", "recoverable", /accepted facts are too long.*\. Accept fewer facts, save/u],
    ["source:synthesis", "failed", /accepted facts are too long.*\. Start a new proposal and accept fewer facts/u],
    ["character:char-1-ann", "recoverable", /generated world is too long.*characters\. Start a new proposal.*larger context window, or lower Maximum output.*first\. To use what is finished instead, choose Review available results\.$/u],
    ["character:char-1-ann", "failed", /generated world is too long.*characters\. Start a new proposal.*larger context window, or lower Maximum output.*first\.$/u]
  ] as const)("does not advise a shorter text when %s is too long in a %s job", (key, status, expected) => {
    const { failure: _failure, ...world } = stage("authoring_context_exceeded", { status: "validated" });
    const shown = text([...(key.startsWith("character:") ? [world] : []), stage("authoring_context_exceeded", { key, status })], status);
    expect(shown).toMatch(expected); expect(shown).not.toMatch(/shorter|Retry/u);
  });

  it("names the world's details when a character of its own is too long", () => {
    for (const status of ["recoverable", "failed"] as const) {
      expect(text([stage("authoring_context_exceeded", { key: "character:0b1c", status })], status)).toMatch(
        /^The description of the character and the details of the world are together too long.*Start a new proposal with a shorter description, or.*larger context window\.$/u);
    }
  });

  it("has a text for every code, and does not repeat what the direct requests say", () => {
    for (const code of authoringFailureCodeSchema.options) {
      expect(text([stage(code)])).toMatch(/^[A-Z].*\.$/u);
      expect(text([stage(code)])).not.toMatch(/character organization|needs review|Review the request|undefined/u);
    }
  });

  it("names what was wrong with an answer, in words of the application", () => {
    expect(text([stage("invalid_authoring_output", { issue: "invalid_json" })])).toBe("The answer of the text model could not be used. Generated authoring JSON is malformed. Choose Retry to try again.");
    // This code without an issue means that no answer was asked for.
    expect(text([stage("invalid_authoring_output")])).toBe("This step did not finish. Choose Retry to try again.");
  });

  it("names the setting of a model that is not verified", () => {
    const unverified = text([stage("authoring_provider_unavailable", { issue: "model_unverified" })]);
    expect(unverified).toMatch(/^The text model is not verified.*provider profile.*Structured output.*Then choose Retry\.$/u);
    expect(unverified).not.toContain("not available");
  });

  it("says that another model answered, and does not blame the answer", () => {
    const mismatch = text([stage("invalid_authoring_output", { issue: "model_mismatch" })]);
    expect(mismatch).toMatch(/^The answer came from another model or provider than the provider profile asks for\. Check it in Settings, then choose Retry\./u);
    expect(mismatch).not.toMatch(/could not be used|PRIVATE/u);
  });

  it("follows the job, not the stored retryable flag or stage", () => {
    // The job of a world whose outline is done still offers Retry after a failure that is not retryable.
    const timeout = (stageName: AuthoringFailure["stage"], retryable: boolean) => stage("authoring_provider_timeout",
      { status: retryable ? "recoverable" : "failed", failure: { code: "authoring_provider_timeout", stage: stageName, retryable, issues: [] } });
    expect(text([timeout("character", false)])).toBe(text([timeout("source", true)]));
    expect(text([timeout("character", false)])).toContain("Choose Retry");
  });

  it("counts only the newest generation of a step, and only while somebody waits for it", () => {
    const old = stage("authoring_provider_timeout"), newer = stage("authoring_provider_rejected", { generation: 2 });
    expect(stoppedStages({ stages: [old, newer] })).toEqual([newer]);
    expect(text([old, newer])).toMatch(/refused the request/u);
    expect(text([old, newer])).not.toContain("too long to answer");
    const { failure: _failure, ...waiting } = newer;
    for (const status of ["queued", "running", "validated", "cancelled"] as const) expect(text([old, { ...waiting, status }], "running")).toBeNull();
    // Cancelling or applying a job leaves its failed steps as they are.
    for (const status of ["cancelled", "applied", "expired"] as const) expect(text([stage("authoring_provider_timeout", { status: "failed" })], status)).toBeNull();
    expect(text([{ ...waiting, status: "recoverable" }])).toBeNull();
  });

  it("says a shared reason once, and names the steps when the reasons differ", () => {
    const at = (key: string, code: AuthoringFailure["code"]) => stage(code, { key });
    const shared = [at("character:char-1-ann", "authoring_provider_timeout"), at("character:char-2-bo", "authoring_provider_timeout")];
    expect(text(shared)).toBe("The text provider took too long to answer. Choose Retry to try again.");
    expect(text([...shared, at("character:char-3-cy", "authoring_provider_rejected")])).toMatch(
      /^character:char-1-ann, character:char-2-bo: The text provider took too long to answer\. Choose Retry to try again\. character:char-3-cy: The text provider refused/u);
  });
});
