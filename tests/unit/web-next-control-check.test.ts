import { describe, expect, it } from "vitest";
// @ts-expect-error JavaScript check scripts intentionally have no declaration files.
import { countPlainControls, findControlViolations, readWebNextSource } from "../../scripts/check-web-next-controls.mjs";

const check = (files: Record<string, string>, remaining: Record<string, number> = {}, permanent: Record<string, number> = {}): string[] => findControlViolations(files, remaining, permanent);

describe("the Web-Next control check", () => {
  it("counts plain controls in markup and in calls that create elements", () => {
    expect(countPlainControls('`<label>Name <input name="a"></label><button type="button">Save</button>`')).toBe(2);
    expect(countPlainControls('document.createElement("button"); node(document, "select"); el("textarea", "x");')).toBe(3);
  });

  it("does not count events, lookups, types or the standard controls", () => {
    expect(countPlainControls('field.addEventListener("input", save); root.querySelector<HTMLInputElement>("input"); new Event("select"); field.type = "button";')).toBe(0);
    expect(countPlainControls('document.createElement("wa-button"); `<wa-input label="Name"></wa-input>`; createButton(document, "Save");')).toBe(0);
  });

  it("refuses a new plain control and a count that is higher than the file needs", () => {
    const one = 'document.createElement("button");';
    expect(check({ "a.ts": one })).toEqual([expect.stringContaining("a.ts: 1 plain controls, 0 allowed")]);
    expect(check({ "a.ts": one + one }, { "a.ts": 1 })).toEqual([expect.stringContaining("2 plain controls, 1 allowed")]);
    expect(check({ "a.ts": one }, { "a.ts": 2 })).toEqual([expect.stringContaining("Lower the count")]);
    expect(check({}, { "a.ts": 1 })).toEqual([expect.stringContaining("the file is gone")]);
    expect(check({ "a.ts": one, "b.ts": one }, { "a.ts": 1 }, { "b.ts": 1 })).toEqual([]);
  });

  it("refuses files of the Nexus interface, and allows links to its pages", () => {
    for (const source of ['import { x } from "../../web/src/character-editor/x.js";', 'const url = "/nexus/image-library-browser.js";', 'import { x } from "../../shared-ui/profile/profile-controls.js";'])
      expect(check({ "a.ts": source })).toEqual([expect.stringContaining("Nexus interface")]);
    expect(check({ "a.ts": '`<a href="/nexus/#world-library">World Management</a>`; import x from "@infinite-quest/client-web";' })).toEqual([]);
  });

  it("allows what both interfaces share about worlds, and counts its controls", () => {
    expect(check({ "a.ts": 'import { x } from "../../shared-ui/world/infinite-worlds-original.js";' })).toEqual([]);
    expect(Object.keys(readWebNextSource())).toEqual(expect.arrayContaining(["ui/controls.ts", "shared-ui/world/infinite-worlds-original.ts"]));
  });
});
