import fs from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { mountWorldCreationPage } from "../../apps/web-next/src/world-creation-page.js";

const webNextRoot = path.resolve(import.meta.dirname, "../../apps/web-next");
const css = fs.readFileSync(path.join(webNextRoot, "src/styles.css"), "utf8");

function creationFixture() {
  const { document } = parseHTML('<html><body><div id="app"></div></body></html>');
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Creation fixture is missing.");
  return { document, root };
}

describe("World Creation Atlas Workspace design contract", () => {
  it("renders only Copy, Paste, and Expand prompt tools with authored SVG icons", () => {
    const { document, root } = creationFixture();
    mountWorldCreationPage(root, { generateWorldPreview: vi.fn() });

    const toolbar = document.querySelector(".creation-prompt-heading .creation-prompt-tools");
    const actions = [...(toolbar?.querySelectorAll<HTMLButtonElement>("button") ?? [])];

    expect(actions.map((action) => action.dataset.action)).toEqual(["copy-prompt", "paste-prompt", "expand-prompt"]);
    expect(actions.every((action) => action.querySelector('svg[aria-hidden="true"]'))).toBe(true);
    expect(actions[0]?.querySelector("span")).toBeNull();
    expect(actions[1]?.querySelector("span")).toBeNull();
    expect(actions[2]?.textContent?.trim()).toBe("Expand");
  });

  it("uses semantic color tokens throughout every creation selector", () => {
    const prohibitedLiteral = /#[\da-f]{3,8}\b|\brgba?\s*\(|\bcolor-mix\s*\(/i;
    const creationRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((match) => match[1].includes(".creation-"));

    expect(creationRules.length).toBeGreaterThan(20);
    expect(creationRules.flatMap((match) => match[2]
      .split(";")
      .map((declaration) => declaration.trim())
      .filter((declaration) => prohibitedLiteral.test(declaration))
      .map((declaration) => `${match[1].trim()} { ${declaration} }`))).toEqual([]);
  });
});
