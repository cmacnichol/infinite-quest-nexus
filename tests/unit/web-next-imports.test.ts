import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkImport, type CheckedImport, type ImportChoices } from "../../apps/web-next/src/imports/import-check.js";
import { mountImportPanel, type ImportPorts } from "../../apps/web-next/src/imports/import-panel.js";
import { recognizeText, type ImportSource } from "../../apps/web-next/src/imports/import-source.js";

const VERSION = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001", PROVIDER = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001";
const choices: ImportChoices = { worldVersionId: "", characterId: "", providerId: "", model: "", writeLastChoices: false, illustrateLastTurn: false };
const text = (value: unknown, name = "pasted-text"): ImportSource => ({ name, kind: "auto", file: null, text: typeof value === "string" ? value : JSON.stringify(value) });
const file = (name: string, content = "zip"): ImportSource => ({ name, kind: "auto", file: new File([content], name), text: "" });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Answers each request with the next of `answers`, and remembers what was sent. */
function server(...answers: (object | [status: number, body: object])[]) {
  const sent: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url: `${init.method} ${url}`, body: init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(String(init.body ?? "null")) });
    const answer = answers.shift() ?? {}, [status, body] = Array.isArray(answer) ? answer : [200, answer];
    return new Response(JSON.stringify(body), { status });
  }));
  return sent;
}

describe("recognizing a source", () => {
  it.each([
    ["an exported world", { format: "infinite-quest-world" }, { type: "world" }],
    ["a campaign", { world: { title: "Glass Atlas" }, turns: [] }, { type: "story" }],
    ["an Infinite Worlds world", { possibleCharacters: [] }, { type: "external", sourceKind: "world_json" }],
    ["an older Infinite Worlds world", { triggerEvents: [], background: "" }, { type: "external", sourceKind: "world_json" }],
    ["a Writing.com story", { info: {}, chapters: { 1: {} } }, { type: "external", sourceKind: "cyoa_json" }]
  ])("knows %s", (_name, value, expected) => expect(recognizeText(text(value))).toMatchObject(expected));

  it("reads JSON between the marks of a chat, and leaves plain text to the server", () => {
    expect(recognizeText(text("```json\n{\"possibleCharacters\":[]}\n```"))).toEqual({ type: "external", sourceKind: "world_json" });
    expect(recognizeText(text("-- Turn 1 --\nThe gate opens."))).toEqual({ type: "external", sourceKind: "auto" });
    expect(recognizeText({ kind: "world_text", text: "A city of glass." })).toEqual({ type: "external", sourceKind: "world_text" });
  });

  it("says what is wrong with something else", () => {
    expect(() => recognizeText(text("  "))).toThrow("There is no text in it.");
    expect(() => recognizeText(text('{"world": {'))).toThrow("A part may be missing at the end.");
    expect(() => recognizeText(text({ name: "package" }))).toThrow("This is not a world, a campaign or an export that can be imported.");
  });
});

describe("checking and importing", () => {
  const signal = new AbortController().signal, none = () => undefined;
  const archive = {
    previewToken: "token", warnings: [], campaign: { title: "The faded mirror", acceptedTurnCount: 7, selectedCharacter: { id: "mara", name: "Mara" } }, world: { title: "Glass Atlas", versionNumber: 2 },
    chronicle: { memoryCount: 9, summaryCount: 1 }, assets: { originalCount: 3 }, destination: { operation: "create_world" }
  };
  const result = { worldId: "world-1", campaignId: "campaign-1", duplicate: false, stats: { turnCount: 7, memoryCount: 9, assetCount: 3 } };

  it("imports a campaign backup with the token of the check, without sending the file again", async () => {
    const sent = server({ ...archive, destination: { operation: "attach_existing_world_version" } }, result);
    const checked = await checkImport(file("backup.zip"), { ...choices, worldVersionId: VERSION }, signal);
    expect(checked).toMatchObject({ title: "The faded mirror", ready: true, asks: { destination: "optional" } });
    expect(checked.facts).toContainEqual(["Goes into", "The world you chose"]);
    const done = await checked.run(none), destination = { kind: "existing_world_version", worldVersionId: VERSION };
    expect(sent.map(({ url }) => url)).toEqual(["POST /api/v1/imports/campaign-archive/preview", "POST /api/v1/imports/campaign-archive"]);
    expect(JSON.parse(sent[0]!.body.destination)).toEqual(destination);
    expect(sent[1]!.body).toEqual({ previewToken: "token", destination });
    expect(done).toEqual({ worldId: "world-1", campaignId: "campaign-1", message: "The campaign is imported: 7 turns, 9 Chronicle memories, 3 images." });
  });

  it("reads an older .story file as text, but not a .zip file that is something else", async () => {
    const unknown: [number, object] = [400, { error: "archive-format-unrecognized", code: "archive-format-unrecognized", message: "Not an archive." }];
    const sent = server(unknown, { kind: "campaign", title: "Night watch", valid: true, duplicate: true, counts: { turns: 1, estimatedHistoryTokens: 1200 }, warnings: [] }, { ...result, duplicate: true });
    const story = { world: { title: "Harbor" }, turns: [{}] }, checked = await checkImport(file("old.story", JSON.stringify(story)), choices, signal);
    expect(checked.facts).toContainEqual(["Story", `1 turn, about ${(1200).toLocaleString()} tokens`]);
    expect(checked.notes).toEqual(["It was imported before. Importing it again opens the one you have."]);
    await expect(checked.run(none)).resolves.toMatchObject({ message: "This campaign was already here, so nothing was added." });
    expect(sent.at(-1)).toEqual({ url: "POST /api/v1/imports/legacy-story", body: { sourceName: "old.story", story } });
    server(unknown);
    await expect(checkImport(file("photos.zip"), choices, signal)).rejects.toThrow("This .zip file is not a campaign backup.");
  });

  it("keeps the character of a story that goes into another world", async () => {
    const sent = server({ valid: true, counts: {} });
    await checkImport(text({ world: {}, turns: [] }), { ...choices, worldVersionId: VERSION }, signal);
    expect(sent[0]!.body).toMatchObject({ targetWorldVersionId: VERSION, characterStrategy: "preserve_source" });
  });

  it("imports an exported world", async () => {
    const sent = server({ title: "Glass Atlas", duplicate: false, counts: { entities: 2, relationships: 1, triggers: 0 }, warnings: ["One picture is missing."] }, { worldId: "world-1", duplicate: false });
    const checked = await checkImport(text({ format: "infinite-quest-world" }), choices, signal);
    expect(checked).toMatchObject({ ready: true, asks: {}, notes: ["One picture is missing."] });
    expect(checked.facts).toContainEqual(["Canon", "2 entities, 1 relationship"]);
    await expect(checked.run(none)).resolves.toMatchObject({ worldId: "world-1", message: expect.stringContaining("one published version and a draft") });
    expect(sent[1]!.url).toBe("POST /api/v1/imports/world");
  });

  it("shows what an Infinite Worlds world keeps and which characters are unfinished", async () => {
    server({
      kind: "world_json", valid: true, title: "Lantern Canal", duplicate: false, warnings: [], counts: { entities: 0, relationships: 0, triggers: 2 }, source: { original: "kept", kept: ["design notes"], unknown: ["harbourBells"] },
      characters: [{ name: "Mira", completeness: { level: "complete", missing: [] } }, { name: "Tobin", completeness: { level: "needs_expansion", missing: ["personality", "motivation"] } }, { name: "Ansel", completeness: { level: "name_only", missing: [] } }]
    }, { kind: "world", worldId: "world-1", duplicate: false });
    const checked = await checkImport(text({ possibleCharacters: [] }), choices, signal);
    expect(checked.characters).toEqual(["Mira", "Tobin: no personality or motivation yet", "Ansel: only a name"]);
    expect(checked.notes).toEqual(["Kept with the world, but not used by stories: design notes.", "Not recognized, but kept with the world: harbourBells.", "Import the story text afterwards to get the campaign."]);
    await expect(checked.run(none)).resolves.toMatchObject({ message: "The world is imported. 2 characters are not finished. Each one is marked in the world editor." });
  });

  it("asks for the world and the character of a story text, and illustrates its last turn afterwards", async () => {
    server({ kind: "story_text", valid: false, warnings: ["Select a published world in World Library before importing its matching story TXT."], counts: { turns: 0 } });
    await expect(checkImport(text("-- Turn 1 --"), choices, signal)).resolves.toMatchObject({ ready: false, asks: { destination: "required", lastTurn: true, provider: false }, notes: ["Choose the world this story was played in. If you do not have it yet, import the world first."] });

    const sent = server({ kind: "story_text", valid: true, title: "Night watch", counts: { turns: 2 }, diagnostics: ["A turn has no action."], warnings: [], selectedCharacterId: "mira", characters: [{ id: "mira", name: "Mira" }, { id: "tobin", name: "Tobin" }] },
      { ...result, kind: "campaign" }, { enabled: true }, { turns: [{ id: "turn-1" }, { id: "turn-2", imagePrompt: "A lantern" }] }, {});
    const checked = await checkImport(text("-- Turn 1 --"), { ...choices, worldVersionId: VERSION, characterId: "mira", illustrateLastTurn: true }, signal);
    expect(checked.asks.character).toEqual({ options: [{ id: "mira", name: "Mira" }, { id: "tobin", name: "Tobin" }], selected: "mira" });
    expect(checked.notes).toEqual(["A turn has no action."]);
    expect(sent[0]!.body).toMatchObject({ sourceKind: "auto", targetWorldVersionId: VERSION, selectedCharacterId: "mira", enrichFinalTurn: false });
    await expect(checked.run(none)).resolves.toMatchObject({ message: expect.stringMatching(/The last turn is being illustrated\.$/u) });
    expect(sent.at(-1)!.url).toBe("POST /api/v1/turns/turn-2/illustrations");
  });

  it("does not lose a finished import when its picture fails", async () => {
    server({ kind: "story_text", valid: true, counts: { turns: 1 }, characters: [] }, { ...result, kind: "campaign" }, [503, { message: "No image provider." }]);
    const checked = await checkImport(text("-- Turn 1 --"), { ...choices, worldVersionId: VERSION, illustrateLastTurn: true }, signal);
    await expect(checked.run(none)).resolves.toMatchObject({ campaignId: "campaign-1", message: expect.stringContaining("The last turn was not illustrated: No image provider.") });
  });

  it("follows a world that the text provider writes", async () => {
    vi.useFakeTimers();
    let finish!: (value: Response) => void;
    server({ kind: "cyoa_json", valid: true, requiresProvider: true, warnings: [], counts: { topLevelTitle: "The old road", layer1ChaptersCount: 3 } });
    const checked = await checkImport(text({ info: {}, chapters: {} }), { ...choices, providerId: PROVIDER, model: "big" }, signal), seen: unknown[] = [];
    expect(checked).toMatchObject({ title: "The old road", ready: true, asks: { provider: true } });
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
      asked.push(url);
      if (init.method === "GET") return Promise.resolve(new Response(JSON.stringify({ progressPercent: 40, message: "Writing the characters" })));
      expect(JSON.parse(String(init.body))).toMatchObject({ providerProfileId: PROVIDER, model: "big", sourceKind: "cyoa_json" });
      return new Promise<Response>((resolve) => { finish = resolve; });
    }));
    const running = checked.run((value) => seen.push(value));
    await vi.advanceTimersByTimeAsync(1100);
    expect(seen).toEqual([{ percent: 40, message: "Writing the characters" }]);
    finish(new Response(JSON.stringify({ kind: "world", worldId: "world-1", duplicate: false })));
    await expect(running).resolves.toMatchObject({ worldId: "world-1" });
    const count = asked.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toHaveLength(count);
  });
});

describe("the import screen", () => {
  const checked = (more: Partial<CheckedImport> = {}): CheckedImport => ({ title: "The faded mirror", ready: true, facts: [["Story", "7 turns"]], characters: [], notes: [], asks: {}, run: async () => ({ message: "Imported.", worldId: "world-1", campaignId: "campaign-1" }), ...more });
  function open(ports: Partial<ImportPorts> = {}) {
    const { document, window } = parseHTML("<html><body></body></html>");
    const check = vi.fn(async (_source: ImportSource, _choices: ImportChoices, _signal: AbortSignal) => checked());
    const panel = mountImportPanel(document as unknown as Document, {
      check, browserStory: () => null, models: async () => [{ value: "big", label: "Big model" }],
      worlds: async () => [{ id: "world-1", title: "Glass Atlas", status: "active", latestVersionId: VERSION }, { id: "world-2", title: "Old harbor", status: "archived", latestVersionId: VERSION }],
      versions: async () => [{ id: "version-1", versionNumber: 1 }, { id: "version-2", versionNumber: 2, releaseNotes: "The maps fade." }],
      providers: async () => [{ id: "image", name: "Painter", providerRole: "image", enabled: true, isDefault: true, defaultModel: null }, { id: PROVIDER, name: "Writer", providerRole: "text", enabled: true, isDefault: true, defaultModel: "small" }] as never, ...ports
    });
    document.body.append(panel.element as never);
    const field = (name: string) => panel.element.querySelector<HTMLElement & { value: string; checked: boolean }>(`[data-import-field="${name}"]`)!;
    const change = (name: string, value: string | boolean) => { const control = field(name); if (typeof value === "string") control.value = value; else control.checked = value; control.dispatchEvent(new window.Event("change") as never); };
    const paste = (value: string) => { field("text").value = value; panel.element.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }) as never); };
    const go = panel.element.querySelector<HTMLElement & { disabled: boolean }>('[data-action="import"]')!, status = panel.element.querySelector('[role="status"]')!;
    return { ...panel, check, field, change, paste, go, status, options: (name: string) => [...field(name).querySelectorAll("wa-option")].map((item) => item.textContent) };
  }

  it("shows what is in a source, imports it and links to the result", async () => {
    const { element, paste, check, go, status } = open();
    expect(element.querySelector<HTMLElement>(".import-found")!.hidden).toBe(true);
    paste("The whole export");
    await vi.waitFor(() => expect(status.textContent).toBe("Ready to import."));
    expect(check.mock.calls[0]![0]).toEqual({ name: "pasted-text", kind: "auto", file: null, text: "The whole export" });
    expect(element.querySelector(".import-found h3")!.textContent).toBe("The faded mirror");
    expect(element.querySelector("dl")!.textContent).toBe("Story7 turns");
    go.click();
    await vi.waitFor(() => expect(element.querySelector<HTMLElement>(".import-done")!.hidden).toBe(false));
    expect(element.querySelector<HTMLElement>(".import-found")!.hidden).toBe(true);
    expect([...element.querySelectorAll(".import-done a")].map((link) => link.getAttribute("href"))).toEqual(["/app/story/campaign-1", "/app/campaigns/campaign-1/overview", "/app/worlds/world-1"]);
  });

  it("puts a campaign into the newest version of a world the player has", async () => {
    const { paste, check, change, go, field, options, status } = open();
    check.mockImplementation(async () => checked({ asks: { destination: "optional" } }));
    paste("A campaign");
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    expect(field("world").hidden).toBe(true);
    change("destination", "other");
    expect(go.disabled).toBe(true);
    expect(status.textContent).toBe("Choose the world it goes into.");
    await vi.waitFor(() => expect(options("world")).toEqual(["Choose a world", "Glass Atlas"]));
    change("world", "world-1");
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    expect(options("version")).toEqual(["Version 2 · The maps fade.", "Version 1"]);
    expect(check.mock.lastCall![1]).toMatchObject({ worldVersionId: "version-2" });
    change("destination", "own");
    await vi.waitFor(() => expect(check.mock.lastCall![1]).toMatchObject({ worldVersionId: "" }));
  });

  it("chooses the usual text provider when one is needed", async () => {
    const { paste, check, change, go, field, options } = open();
    check.mockImplementation(async (_source, { providerId }) => checked({ ready: Boolean(providerId), asks: { provider: true } }));
    paste("A world to write");
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    expect(options("provider")).toEqual(["Writer"]);
    await vi.waitFor(() => expect(options("model")).toEqual(["The usual one: small", "Big model"]));
    change("model", "big");
    expect(check.mock.lastCall![1]).toMatchObject({ providerId: PROVIDER, model: "big" });
    expect(field("model").hidden).toBe(false);
  });

  it("explains a problem and lets the player try again", async () => {
    const { element, paste, check, go, status } = open(), again = () => [...element.querySelectorAll<HTMLElement>("wa-button")].find((item) => item.textContent === "Check again")!;
    check.mockRejectedValueOnce(new Error("The server is not there."));
    paste("A campaign");
    await vi.waitFor(() => expect(status.textContent).toBe("The server is not there."));
    expect(element.querySelector<HTMLElement>(".import-found")!.hidden).toBe(true);
    expect(again().parentElement!.hidden).toBe(false);
    again().click();
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    expect(again().parentElement!.hidden).toBe(true);
  });

  it("ignores the answer for a source that was replaced", async () => {
    const { element, paste, check, status } = open();
    let late!: (value: CheckedImport) => void;
    check.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    paste("The first");
    paste("The second");
    await vi.waitFor(() => expect(status.textContent).toBe("Ready to import."));
    late(checked({ title: "The first" }));
    await Promise.resolve();
    expect(element.querySelector(".import-found h3")!.textContent).toBe("The faded mirror");
  });

  it("offers a story that is still in the browser", async () => {
    const { element, check } = open({ browserStory: () => JSON.stringify({ world: { title: "Harbor" }, turns: [{}, {}] }) });
    const button = [...element.querySelectorAll<HTMLElement>("wa-button")].find((item) => item.textContent!.startsWith("Import the story in this browser"))!;
    expect(button.textContent).toBe("Import the story in this browser: “Harbor”, 2 turns");
    button.click();
    expect(check.mock.lastCall![0]).toMatchObject({ name: "browser-local-storage.story" });
  });
});
