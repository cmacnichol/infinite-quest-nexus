import { projectAuthoringFailure as projectDomainFailure } from "../../packages/domain/src/authoring-output.js";
import { describe, expect, it } from "vitest";
import { authoringFailureText, parseAuthoringFailure, unverifiedModelText } from "../../apps/web-next/src/authoring-errors.js";
import type { AuthoringJobView } from "../../packages/contracts/src/authoring.js";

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

describe("a saved job whose model is not verified", () => {
  const failure = (code: string) => parseAuthoringFailure({ code: "authoring_provider_unavailable", stage: "world", retryable: true, issues: [{ path: "", code, message: "PRIVATE_PROVIDER_TEXT" }] })!;
  const stage = (generation: number, status: string, code?: string) => ({ id: `stage-${generation}`, key: "world", generation, status, attemptCount: 1, ...(code ? { failure: failure(code) } : {}) });
  const text = (...stages: ReturnType<typeof stage>[]) => unverifiedModelText({ stages } as unknown as Pick<AuthoringJobView, "stages">);

  it("names the setting to change, without text of the provider", () => {
    expect(text(stage(1, "recoverable", "model_unverified"))).toMatch(/not verified.*provider profile.*Structured output.*Retry/u);
    expect(failure("model_unverified").issues).toEqual([expect.objectContaining({ code: "model_unverified", message: expect.stringContaining("Structured output") })]);
  });

  it("says nothing for another reason, a cancelled stage, or a stage that was retried", () => {
    expect(text(stage(1, "recoverable", "invalid_json"))).toBeNull();
    expect(text(stage(1, "recoverable"))).toBeNull();
    expect(text(stage(1, "cancelled", "model_unverified"))).toBeNull();
    expect(text(stage(1, "recoverable", "model_unverified"), stage(2, "queued"))).toBeNull();
  });
});
