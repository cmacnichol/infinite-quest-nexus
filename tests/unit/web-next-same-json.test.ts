import { describe, expect, it } from "vitest";
import { sameJson } from "../../apps/web-next/src/same-json.js";

describe("sameJson", () => {
  it("ignores the order of keys at every depth and a key without a value", () => {
    expect(sameJson({ name: "Mira", stats: [{ name: "Wit", value: 2 }] }, { stats: [{ value: 2, name: "Wit" }], name: "Mira" })).toBe(true);
    expect(sameJson({ name: "Mira", photo: undefined }, { name: "Mira" })).toBe(true);
  });

  it("notices other values, another list order and a missing key", () => {
    expect(sameJson({ name: "Mira" }, { name: "Miro" })).toBe(false);
    expect(sameJson(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameJson({ name: "Mira", photo: null }, { name: "Mira" })).toBe(false);
    expect(sameJson(null, undefined)).toBe(false);
  });
});
