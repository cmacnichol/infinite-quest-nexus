import { describe, expect, it } from "vitest";
import { trackingProviderView } from "../../packages/client-core/src/characters/tracking-provider.js";

const providers = [
  { id: "b", name: "Local model", providerRole: "text", providerType: "openai_compatible", enabled: true },
  { id: "a", name: "Hosted", providerRole: "text", providerType: "openrouter", enabled: true },
  { id: "c", name: "LM Studio", providerRole: "text", providerType: "lmstudio", enabled: true },
  { id: "d", name: "Pictures", providerRole: "image", providerType: "sogni", enabled: true },
  { id: "e", name: "Off", providerRole: "text", providerType: "openrouter", enabled: false },
  { id: "f", name: "Memory", providerRole: "embedding", providerType: "openai_compatible", enabled: true }];

describe("Tracking provider select", () => {
  it("lists the story provider first, then the profiles that can track characters, by name", () => {
    expect(trackingProviderView(providers, null)).toEqual({ value: "", warning: null, options: [
      { value: "", label: "Story provider", disabled: false },
      { value: "a", label: "Hosted", disabled: false }, { value: "b", label: "Local model", disabled: false }] });
  });
  it("treats a profile without a role as a text profile", () => {
    expect(trackingProviderView([{ id: "g", name: "Older", providerType: "openrouter" }], null).options.map(option => option.value)).toEqual(["", "g"]);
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
