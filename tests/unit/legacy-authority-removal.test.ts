import { describe, expect, it } from "vitest";
// @ts-expect-error The source inventory is an executable ESM guard.
import * as legacyAuthorityGuard from "../../scripts/check-legacy-authority-removal.mjs";

const { checkLegacyAuthorityRemoval } = legacyAuthorityGuard as unknown as Readonly<{
  checkLegacyAuthorityRemoval(
    sources: readonly Readonly<{ file: string; text: string }>[],
  ): readonly string[];
}>;

describe("legacy authority removal", () => {
  it("rejects a retired authority even when nothing imports it", () => {
    expect(checkLegacyAuthorityRemoval([{
      file: "services/api/src/asset-service.ts",
      text: "export function queryAssets() {}",
    }])).toEqual([
      "services/api/src/asset-service.ts: retired API authority must be deleted from the production tree",
    ]);
  });
});
