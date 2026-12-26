import { describe, expect, it } from "vitest";
import { trackingProviderView } from "../../packages/client-core/src/characters/tracking-provider.js";

const providers = [
  { id: "b", name: "Local model", providerRole: "text", providerType: "openai_compatible", enabled: true },
  { id: "a", name: "Hosted", providerRole: "text", providerType: "openrouter", enabled: true },
  { id: "c", name: "LM Studio", providerRole: "text", providerType: "lmstudio", enabled: true },
  { id: "d", name: "Pictures", providerRole: "image", providerType: "sogni", enabled: true },
  { id: "e", name: "Off", providerRole: "text", providerType: "openrouter", enabled: false },
  { id: "f", name: "Memory", providerRole: "embedding", providerType: "openai_compatible", enabled: true },
  { id: "h", name: "Auxiliary", providerRole: "auxiliary", providerType: "openrouter", enabled: true, isDefault: true }];

describe("Tracking provider select", () => {
  it("lists the default and the story provider first, then the profiles that can track characters, by name", () => {
    expect(trackingProviderView(providers, "default")).toEqual({ value: "default", warning: null, defaultNote: "", check: null, options: [
      { value: "default", label: "Default", disabled: false }, { value: "story", label: "Story provider", disabled: false },
      { value: "a", label: "Hosted", disabled: false }, { value: "b", label: "Local model", disabled: false }] });
  });
  it("treats a profile without a role as a text profile", () => {
    expect(trackingProviderView([{ id: "g", name: "Older", providerType: "openrouter" }], "story").options.map(option => option.value)).toEqual(["default", "story", "g"]);
  });
  it("keeps native profiles selectable and does not ask for a check that the server makes by itself", () => {
    const native = { id: "native", name: "Native", providerType: "openai", defaultModel: "model" };
    expect(trackingProviderView([native], native.id).options).toContainEqual({ value: native.id, label: native.name, disabled: false });
    const unverified = { responseFormatCapability: { model: "model", operations: [{ operation: "cast_discovery", streaming: false, status: "unknown", reason: "unverified" }] } };
    for (const providerType of ["openai", "openai_compatible"]) {
      expect(trackingProviderView([{ ...native, providerType }], native.id).warning).toBeNull();
      expect(trackingProviderView([{ ...native, ...unverified, providerType }], native.id).warning).toBeNull();
    }
  });
  it("warns about an OpenRouter model that the server cannot check by itself, including inheritance", () => {
    const routed = { id: "routed", name: "Routed", providerType: "openrouter", defaultModel: "model" };
    const capability = (status: string, reason: string | null, expiresAt?: string) => ({ ...routed, responseFormatCapability: { model: "model",
      operations: [{ operation: "cast_discovery", streaming: false, status, reason, expiresAt }] } });
    // An older server and a preset say nothing about it.
    expect(trackingProviderView([routed], routed.id).warning).toBeNull();
    expect(trackingProviderView([capability("unknown", "unverified")], routed.id).warning).toMatch(/^Tracking is unverified\. .*OpenRouter preset/u);
    expect(trackingProviderView([capability("unknown", "expired")], "story", { storyProfileId: routed.id }).warning).toContain("expired");
    expect(trackingProviderView([{ ...capability("unknown", "expired"), isDefault: true }], "story").warning).toContain("expired");
    // On the default it matters only when the story model tracks, and nothing is said before that is known.
    const auxiliary = { providerProfileId: "h", name: "Auxiliary", model: "small-model" };
    for (const [trackingDefault, warned] of [[undefined, false], [{ auxiliary, problem: null }, false], [{ auxiliary, problem: "invalid_answer" }, true], [{ auxiliary: null, problem: null }, true], [null, true]] as const) {
      expect(trackingProviderView([capability("unknown", "expired")], "default", { storyProfileId: routed.id, trackingDefault }).warning !== null).toBe(warned);
    }
    expect(trackingProviderView([capability("verified", null, "2026-01-01T00:00:00.000Z")], routed.id).warning).toBeNull();
    expect(trackingProviderView([capability("verified", null, "2026-01-01T00:00:00.000Z")], routed.id, { unexpired: () => false }).warning).toContain("expired");
    expect(trackingProviderView([capability("unknown", "expired"), ...providers], "a", { storyProfileId: routed.id }).warning).toBeNull();
  });
  it("names the model that the default is now", () => {
    const view = trackingProviderView(providers, "story", { trackingDefault: { auxiliary: { providerProfileId: "h", name: "Auxiliary", model: "small-model" }, problem: null } });
    expect(view.options[0]).toEqual({ value: "default", label: "Default: Auxiliary", disabled: false });
    expect(view).toMatchObject({ value: "story", check: null, defaultNote: "Default now uses small-model. When it cannot read a turn, the story model reads that turn." });
  });
  it.each([
    ["check_running", "Default now uses the story model, until Nexus has checked Auxiliary.", "Check now"],
    ["invalid_answer", "Default now uses the story model instead of Auxiliary. The model did not copy a short test text correctly.", "Check again"],
    ["provider_unreachable", "Default now uses the story model instead of Auxiliary. The provider did not answer.", "Check again"],
    ["runaway_output", "Default now uses the story model instead of Auxiliary. The model kept writing until its output limit and gave no usable answer. Choose another model.", "Check again"],
    // Another test request would not change what the profile's own settings say.
    ["provider_unsupported", "Default now uses the story model instead of Auxiliary. This type of provider cannot track characters.", null],
    ["manual_check_required", "Default now uses the story model instead of Auxiliary. Nexus cannot check this OpenRouter model by itself.", null]
  ] as const)("says why the Auxiliary model does not track: %s", (problem, note, check) => {
    const view = trackingProviderView(providers, "default", { trackingDefault: { auxiliary: { providerProfileId: "h", name: "Auxiliary", model: "small-model" }, problem } });
    expect(view.options[0]!.label).toBe("Default: story model");
    expect(view.defaultNote.startsWith(note)).toBe(true); expect(view.check).toBe(check);
  });
  it.each([["default", "there is no default Auxiliary model"], ["story", "this campaign uses it in place of an Auxiliary model"], ["h", "the Auxiliary model of this campaign is unavailable"]])(
    "says why there is no Auxiliary model when the campaign's choice is %s", (auxiliaryModelChoice, reason) => {
      expect(trackingProviderView(providers, "default", { auxiliaryModelChoice, trackingDefault: { auxiliary: null, problem: null } }))
        .toMatchObject({ check: null, defaultNote: `Default now uses the story model, because ${reason}.` });
    });
  it("says so when it could not read what the default is", () =>
    expect(trackingProviderView(providers, "default", { trackingDefault: null })).toMatchObject({ check: null, defaultNote: "Nexus could not read which model the default is now." }));
  it("selects the saved provider", () => expect(trackingProviderView(providers, "b")).toMatchObject({ value: "b", warning: null }));
  it.each([["e", "Off (unavailable)"], ["c", "LM Studio (unavailable)"], ["d", "Pictures (unavailable)"], ["zz", "Unknown provider (unavailable)"]])(
    "keeps the saved provider %s in the list when it cannot be used", (id, label) => {
      const view = trackingProviderView(providers, id);
      expect(view.value).toBe(id);
      expect(view.options).toContainEqual({ value: id, label, disabled: true });
      expect(view.options.filter(option => option.value === id)).toHaveLength(1);
      expect(view.warning).toBe("This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.");
    });
});
