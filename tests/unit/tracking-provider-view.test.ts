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
  it("lists the story provider first, then the profiles that can track characters, by name", () => {
    expect(trackingProviderView(providers, null)).toEqual({ value: "", warning: null, options: [
      { value: "", label: "Story provider", disabled: false },
      { value: "a", label: "Hosted", disabled: false }, { value: "b", label: "Local model", disabled: false }] });
  });
  it("treats a profile without a role as a text profile", () => {
    expect(trackingProviderView([{ id: "g", name: "Older", providerType: "openrouter" }], null).options.map(option => option.value)).toEqual(["", "g"]);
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
    expect(trackingProviderView([capability("unknown", "expired")], null, routed.id).warning).toContain("expired");
    expect(trackingProviderView([{ ...capability("unknown", "expired"), isDefault: true }], null).warning).toContain("expired");
    expect(trackingProviderView([capability("verified", null, "2026-01-01T00:00:00.000Z")], routed.id).warning).toBeNull();
    expect(trackingProviderView([capability("verified", null, "2026-01-01T00:00:00.000Z")], routed.id, null, () => false).warning).toContain("expired");
    expect(trackingProviderView([capability("unknown", "expired"), ...providers], "a", routed.id).warning).toBeNull();
  });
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
