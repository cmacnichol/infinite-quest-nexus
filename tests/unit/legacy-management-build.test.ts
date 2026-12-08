import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";

describe("legacy management build contracts", () => {
  test("uses one authoritative source controller and removes the copied public controller", () => {
    expect(existsSync("apps/web/src/nexus.js")).toBe(true);
    expect(existsSync("apps/web/public/nexus.js")).toBe(false);
  });

  test("bridge remains Node-safe and retains named compatibility exports", async () => {
    expect(typeof document).toBe("undefined");
    const bridge = await import("../../apps/web/src/legacy-management-entry.js");
    for (const name of [
      "createSelectionEditorState",
      "reduceSelectionEditor",
      "serializeSelectionEditorPatch",
      "createProviderPresetsApi",
      "createLegacySectionLoader",
      "createEditSession",
      "bindEditDialogDismissal",
      "requestEditDismissal"
    ] as const) {
      expect(typeof bridge[name], name).toBe("function");
    }
  });
});
