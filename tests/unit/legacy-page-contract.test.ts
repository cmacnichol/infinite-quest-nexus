import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { renderCharacterEditor } from "../../apps/web/src/character-editor/renderer.js";

/** The legacy scripts look elements up by ID, so a renamed or missing ID fails only when that line runs. */
const pages = [
  { name: "Nexus", html: "apps/web/public/index.html", script: "apps/web/src/nexus.js", lookup: /\belements\.([A-Za-z_]\w*)/gu },
  { name: "Story", html: "apps/web/public/story.html", script: "apps/web/src/story.js", lookup: /\$\("([^"]+)"\)/gu },
  { name: "Provider settings", html: "apps/web-next/src/settings/provider-editor.html", script: "apps/web-next/src/settings/provider-editor.js", lookup: /\belements\.([A-Za-z_]\w*)/gu }
].map(page => {
  const source = readFileSync(page.html, "utf8");
  const { document } = parseHTML(/<html/iu.test(source) ? source : `<!doctype html><html><body>${source}</body></html>`);
  if (page.name === "Nexus") renderCharacterEditor(document.querySelector("#characterDialog")!, null, {});
  return { ...page, document, script: readFileSync(page.script, "utf8") };
});

describe.each(pages)("$name page", ({ document, script, lookup }) => {
  const ids = [...document.querySelectorAll("[id]")].map(element => element.id);

  it("contains every element its script uses", () => {
    const created = new Set([...script.matchAll(/(?:\.id = |\bid=\\?)["'`]([\w-]+)/gu)].map(match => match[1]));
    const used = [...new Set([...script.matchAll(lookup)].map(match => match[1]!))];
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter(id => !ids.includes(id) && !created.has(id))).toEqual([]);
  });

  it("has unique IDs", () => {
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });

  it("resolves every label, control and description reference", () => {
    const broken: string[] = [];
    for (const attribute of ["for", "aria-labelledby", "aria-describedby", "aria-controls", "list"]) {
      for (const element of document.querySelectorAll(`[${attribute}]`)) {
        for (const id of element.getAttribute(attribute)!.split(/\s+/u)) if (!ids.includes(id)) broken.push(`${attribute}="${id}"`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("names every dialog, tab panel and form control", () => {
    const named = (element: Element) => Boolean(element.getAttribute("aria-label")?.trim() || element.getAttribute("aria-labelledby")
      || element.getAttribute("label")?.trim() || (element.localName === "wa-checkbox" && element.textContent?.trim())
      || element.closest("label")?.textContent?.trim() || (element.id && document.querySelector(`label[for="${element.id}"]`)));
    const controls = document.querySelectorAll("dialog, [role=dialog], [role=tabpanel], input:not([type=hidden]), select, textarea, wa-input, wa-textarea, wa-select, wa-checkbox, wa-radio-group");
    expect([...controls].filter(element => !named(element)).map(element => element.outerHTML.slice(0, 160))).toEqual([]);
  });

  it("says what every button does and never submits a form by accident", () => {
    const buttons = [...document.querySelectorAll("button, wa-button")];
    expect(buttons.filter(button => !(button.getAttribute("aria-label") || button.textContent)?.trim()).map(button => button.outerHTML)).toEqual([]);
    // A Web Awesome button submits only when its type says so.
    expect(buttons.filter(button => button.localName === "button" && button.closest("form:not([method=dialog])") && !button.getAttribute("type")).map(button => button.outerHTML)).toEqual([]);
  });
});

it("Story sends a reader who has no provider to the provider settings", () => {
  const story = pages.find(page => page.name === "Story")!.document;
  expect(story.querySelector("#btnGettingConfigureProviders")?.getAttribute("href")).toBe("/app/settings?section=providers");
});
