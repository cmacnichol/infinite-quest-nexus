import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { PlayableCharacter, WorldContent } from "../../packages/contracts/src/index.js";
import { fieldError, type CheckControl, type FieldControl } from "../../apps/web-next/src/ui/controls.js";
import type { EditableWorldDraft } from "../../apps/web-next/src/world-editor-model.js";
import { openEntityConversion } from "../../apps/web-next/src/worlds/convert-entities.js";
import { openCastSuggestions } from "../../apps/web-next/src/worlds/suggest-cast.js";
import { installDialogs, pressEscape } from "../helpers/dialogs.js";

function page() {
  const { document, window } = parseHTML("<html><body></body></html>");
  window.HTMLElement.prototype.focus = function focus() { Object.defineProperty(document, "activeElement", { configurable: true, value: this }); };
  installDialogs(document as unknown as Document);
  const find = <T extends HTMLElement>(selector: string) => document.querySelector(selector) as unknown as T;
  const button = (label: string) => [...document.querySelectorAll("dialog wa-button")].find((item) => item.textContent === label) as unknown as HTMLElement & { disabled: boolean };
  const type = (field: FieldControl, value: string) => { field.value = value; field.dispatchEvent(new window.Event("input", { bubbles: true }) as never); };
  const tick = (box: CheckControl, on = true) => { box.checked = on; box.dispatchEvent(new window.Event("change", { bubbles: true }) as never); };
  return { document: document as unknown as Document, find, button, type, tick };
}

const seed = (name: string) => ({ seedId: name, name, role: `${name}'s role`, concept: `${name}'s idea` });
const written = (name: string) => ({ id: `server-${name}`, name, characterText: "", rpgStats: [{ name: "Wits" }], defaultTriggers: [], source: {}, profile: { story: { role: "Keeper", background: "Kept the lamps." } } }) as unknown as PlayableCharacter;

function suggestions(names = ["Ines", "Tomas"], existing: string[] = []) {
  const tools = page(), added: PlayableCharacter[] = [];
  const content = () => ({ playableCharacters: [...existing.map((name) => ({ id: name, name })), ...added], entities: [] }) as unknown as WorldContent;
  const ports = {
    content, add: vi.fn((characters: PlayableCharacter[]) => { added.push(...characters); }),
    closed: vi.fn(), suggest: vi.fn().mockResolvedValue({ seeds: names.map(seed) }),
    expand: vi.fn((_content: WorldContent, { name }: { name: string }, _signal: AbortSignal) => Promise.resolve({ character: written(name) }))
  };
  openCastSuggestions(tools.document, ports);
  const rows = () => [...tools.document.querySelectorAll<HTMLElement>(".suggest-cast-row")];
  const status = () => tools.find(".suggest-cast-status").textContent;
  const ask = async () => { tools.button("Suggest characters").click(); await vi.waitFor(() => expect(rows()).toHaveLength(names.length)); };
  return { ...tools, ports, rows, status, ask };
}

describe("suggesting a cast", () => {
  it("asks for ideas, writes the selected ones and adds them as supporting characters", async () => {
    const { document, find, button, type, tick, ports, rows, ask, status } = suggestions();
    type(find("wa-textarea"), "Rivals at court");
    await ask();
    expect(ports.suggest).toHaveBeenCalledWith(expect.anything(), 5, "Rivals at court", expect.any(AbortSignal));
    tick(rows()[1]!.querySelector("wa-checkbox")!, false);
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(status()).toContain("The characters are ready."));
    expect(ports.expand).toHaveBeenCalledOnce();
    expect(rows()[0]!.textContent).toContain("Kept the lamps.");
    button("Add to the draft").click();
    expect(ports.add.mock.calls[0]![0]).toEqual([expect.objectContaining({ name: "Ines", campaignUse: "supporting", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: [] })]);
    expect(ports.add.mock.calls[0]![0][0]!.id).not.toBe("server-Ines");
    expect(rows()).toHaveLength(1);
    expect(document.querySelector("dialog")!.hasAttribute("open")).toBe(true);
    expect(ports.closed).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>(".app-dialog__close")!.click();
    button("Discard").click();
    await vi.waitFor(() => expect(ports.closed).toHaveBeenCalledWith(true));
  });

  it("says how many requests the next step makes, and nothing when there is none", async () => {
    const { find, button, type, tick, rows, ask, status } = suggestions(), cost = () => find(".suggest-cast-cost").textContent;
    expect(cost()).toContain("One request for the ideas, then one for each character: 6 in total.");
    expect(cost()).toContain("four for each, or eight when the story model takes over from the Auxiliary model.");
    type(find('wa-input[type="number"]'), "3");
    expect(cost()).toContain("4 in total.");
    await ask();
    expect(cost()).toContain("One request for each selected character: 2 in total.");
    tick(rows()[1]!.querySelector("wa-checkbox")!, false);
    expect(cost()).toContain("1 in total.");
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(status()).toContain("ready"));
    expect(cost()).toBe("");
  });

  it("asks only for 3 to 8 characters", () => {
    const { find, button, type, ports } = suggestions(), count = find<FieldControl>('wa-input[type="number"]');
    type(count, "9");
    button("Suggest characters").click();
    expect(fieldError(count)).toBe("Enter a number from 3 to 8.");
    expect(ports.suggest).not.toHaveBeenCalled();
  });

  it("does not write a character whose name is taken, in the world or among the suggestions", async () => {
    const { button, type, ports, rows, ask, status } = suggestions(["mara ", "Ines", "INES"], ["Mara"]);
    await ask();
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(status()).toBe("Some characters need attention."));
    expect(ports.expand).toHaveBeenCalledOnce();
    expect(rows()[0]!.textContent).toContain("Another character already has this name.");
    expect(rows()[2]!.textContent).toContain("Another character already has this name.");
    type(rows()[0]!.querySelector("wa-input")!, "Sela");
    [...rows()[0]!.querySelectorAll<HTMLElement>("wa-button")].find((item) => item.textContent === "Try again")!.click();
    await vi.waitFor(() => expect(rows()[0]!.textContent).toContain("Ready to add."));
  });

  it("checks a name again that was changed after the character was written", async () => {
    const { button, type, ports, rows, ask, status } = suggestions(["Ines"], ["Mara"]);
    await ask();
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(status()).toContain("ready"));
    type(rows()[0]!.querySelector("wa-input")!, "Mara");
    button("Add to the draft").click();
    expect(status()).toBe("Another character is already called Mara. Change the name or clear its selection.");
    expect(ports.add).not.toHaveBeenCalled();
    type(rows()[0]!.querySelector("wa-input")!, "Selma");
    button("Add to the draft").click();
    expect(ports.add.mock.calls[0]![0][0]!.name).toBe("Selma");
  });

  it("stops after the character that is being written and keeps it", async () => {
    const { button, ports, rows, ask, status } = suggestions();
    await ask();
    let finish!: () => void;
    ports.expand.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ character: written("Ines") }); }));
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    button("Stop").click();
    finish();
    await vi.waitFor(() => expect(status()).toBe("Stopped. The finished characters are ready."));
    expect(ports.expand).toHaveBeenCalledOnce();
    expect(rows()[0]!.textContent).toContain("Ready to add.");
  });

  it("shows the provider's own reason and lets the ideas be asked for again", async () => {
    const { document, button, ports, status } = suggestions();
    ports.suggest.mockRejectedValueOnce(new Error("The text provider is not set up."));
    button("Suggest characters").click();
    await vi.waitFor(() => expect(status()).toBe("The text provider is not set up."));
    expect(button("Suggest again").disabled).toBe(false);
    expect(document.querySelector("dialog")!.hasAttribute("open")).toBe(true);
  });

  it("asks before it discards suggestions and then ends the running request", async () => {
    const { document, button, ports, ask } = suggestions(), dialog = document.querySelector<HTMLDialogElement>(".suggest-cast")!;
    await ask();
    pressEscape(dialog);
    expect(dialog.hasAttribute("open")).toBe(true);
    ports.expand.mockImplementationOnce(() => new Promise(() => undefined));
    button("Write the selected characters").click();
    await vi.waitFor(() => expect(ports.expand).toHaveBeenCalled());
    button("Discard").click();
    await vi.waitFor(() => expect(document.querySelector(".suggest-cast")).toBeNull());
    expect(ports.expand.mock.calls[0]![2].aborted).toBe(true);
  });
});

describe("making characters of entities", () => {
  const entity = (id: string, name: string, extra: object = {}) => ({ id, name, type: "character", description: `${name} keeps the dome.`, ...extra });
  function conversion(entities: unknown[], playableCharacters: unknown[] = []) {
    const tools = page(), convert = vi.fn();
    openEntityConversion(tools.document, { entities, playableCharacters } as unknown as EditableWorldDraft, convert);
    const rows = [...tools.document.querySelectorAll<HTMLElement>(".convert-entities-row")];
    const box = (row: number, index = 0) => rows[row]!.querySelectorAll("wa-checkbox")[index] as unknown as CheckControl;
    const name = (row: number) => rows[row]!.querySelector("wa-input") as unknown as FieldControl;
    return { ...tools, convert, rows, box, name, status: () => tools.find(".convert-entities-status").textContent };
  }

  it("adds supporting characters and links their entities, which stay", () => {
    const place = { id: "dome", name: "Dome", type: "location" }, { document, button, tick, convert, rows, box, name } = conversion([entity("e1", "Mara"), place, entity("e2", "Ines")]);
    expect(rows).toHaveLength(2);
    expect(name(0).hidden).toBe(true);
    tick(box(0));
    expect(name(0).hidden).toBe(false);
    button("Make characters").click();
    const [next, count] = convert.mock.calls[0]!;
    expect(count).toBe(1);
    expect(next.playableCharacters).toEqual([expect.objectContaining({ name: "Mara", campaignUse: "supporting", startingCastDefault: false, source: { type: "world-entity", entityId: "e1" } })]);
    expect(next.entities).toEqual([{ ...entity("e1", "Mara"), linkedCharacterId: next.playableCharacters[0].id }, place, entity("e2", "Ines")]);
    expect(document.querySelector(".convert-entities")).toBeNull();
  });

  it("can keep the old name as an alias and warns about a name that is used twice", () => {
    const { button, type, tick, convert, rows, box, name } = conversion([entity("e1", "Mara"), entity("e2", "mara")]);
    expect(rows[0]!.querySelector(".convert-entities-shared")!.textContent).toContain("Also used by another character or entity: Mara.");
    tick(box(0));
    type(name(0), "Mara Vale");
    expect(rows[1]!.querySelector(".convert-entities-shared")!.textContent).toBe("");
    tick(box(0, 1));
    expect(rows[1]!.querySelector(".convert-entities-shared")!.textContent).toContain("mara");
    button("Make characters").click();
    expect(convert.mock.calls[0]![0].playableCharacters[0].profile.identity.aliases).toEqual(["Mara"]);
  });

  it("refuses nothing selected, a taken name and entities that share an ID", () => {
    const { button, type, tick, convert, box, name, status } = conversion([entity("e1", "Mara"), entity("same", "Ines"), entity("same", "Tomas")], [{ id: "hero", name: "Mara" }]);
    button("Make characters").click();
    expect(status()).toBe("Select at least one entity.");
    tick(box(0));
    button("Make characters").click();
    expect(fieldError(name(0))).toBe("Another character already has this name.");
    type(name(0), "Mara Vale");
    expect(fieldError(name(0))).toBe("");
    tick(box(1));
    button("Make characters").click();
    expect(status()).toContain("Two entities have the ID “same”.");
    expect(convert).not.toHaveBeenCalled();
  });
});
