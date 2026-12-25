import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayableCharacter, WorldContent } from "../../packages/contracts/src/index.js";
import { openCastSuggestions } from "../../apps/web/src/character-editor/suggest-cast.js";
import { installDialogs } from "../helpers/dialogs.js";

afterEach(() => { vi.unstubAllGlobals(); });

function open() {
  const { document, window } = parseHTML("<html><body></body></html>");
  window.HTMLElement.prototype.focus = function focus() {};
  installDialogs(document as unknown as Document);
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { confirm: () => true });
  const suggest = vi.fn((_content: WorldContent, _count: number, _direction: string, _signal: AbortSignal) => Promise.resolve({ seeds: [{ seedId: "one", name: "Ines", role: "Keeper", concept: "Keeps the lamps." }] }));
  const expand = vi.fn((_content: WorldContent, _seed: object, _signal: AbortSignal) => new Promise<{ character: PlayableCharacter }>(() => undefined));
  openCastSuggestions({ content: () => ({ playableCharacters: [], entities: [] }) as unknown as WorldContent, provider: () => true, suggest, expand, edit: vi.fn(), add: vi.fn() });
  // Linkedom has neither of these for a number field.
  const count = document.querySelector("input") as unknown as { reportValidity(): boolean; valueAsNumber: number };
  count.reportValidity = () => true;
  Object.defineProperty(count, "valueAsNumber", { value: 5 });
  const click = (label: string) => ([...document.querySelectorAll("button")].find((item) => item.textContent === label) as unknown as { onclick(): void }).onclick();
  return { document, suggest, expand, click };
}

describe("suggesting a cast in Nexus", () => {
  it("ends the running request when the dialog closes", async () => {
    const { document, suggest, expand, click } = open();
    click("Suggest seeds");
    await vi.waitFor(() => expect(document.querySelector("fieldset")).not.toBeNull());
    click("Expand selected");
    await vi.waitFor(() => expect(expand).toHaveBeenCalledOnce());
    const signal = expand.mock.calls[0]![2];
    expect(suggest.mock.calls[0]![3]).toBe(signal);
    expect(signal.aborted).toBe(false);
    click("Close");
    expect(signal.aborted).toBe(true);
    expect(document.querySelector("dialog")).toBeNull();
  });
});
