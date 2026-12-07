import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const webNextRoot = path.resolve(import.meta.dirname, "../../apps/web-next");
const css = fs.readFileSync(path.join(webNextRoot, "src/styles.css"), "utf8");

function rule(selector: string): string {
  const normalizedSelector = selector.replace(/\s+/g, " ").trim();
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].replace(/\s+/g, " ").trim() === normalizedSelector) return match[2];
  }
  return "";
}

describe("World Editor design contract", () => {
  it("uses semantic colors and a theme-invariant overlay throughout editor selectors", () => {
    const editorRules = [...css.matchAll(/([^{}]*(?:editor|draft-ledger|collection|cover-artwork|field-error|advanced-json|structured-fields|save-conflict)[^{}]*)\{([^{}]*)\}/g)];
    const literalColors = editorRules.flatMap(([, selector, declarations]) =>
      [...declarations.matchAll(/#[\da-f]{3,8}\b|\brgba?\s*\(|\bcolor-mix\s*\(/gi)]
        .map((match) => `${selector.trim()}: ${match[0]}`)
    );

    expect(editorRules.length).toBeGreaterThan(0);
    expect(literalColors).toEqual([]);
    expect(rule(".cover-artwork::after")).toMatch(/var\(--artwork-overlay\)/);
  });
});
