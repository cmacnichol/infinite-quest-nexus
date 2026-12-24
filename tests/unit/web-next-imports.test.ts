import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkImport, type CheckedImport, type ImportChoices, type ImportWatcher } from "../../apps/web-next/src/imports/import-check.js";
import { mountImportPanel, type ImportPorts } from "../../apps/web-next/src/imports/import-panel.js";
import { recognizeText, type ImportSource } from "../../apps/web-next/src/imports/import-source.js";

const VERSION = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001", PROVIDER = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001";
const choices: ImportChoices = { worldVersionId: "", characterId: "", providerId: "", model: "", writeLastChoices: false, illustrateLastTurn: false };
const text = (value: unknown, name = "pasted-text"): ImportSource => ({ name, kind: "auto", file: null, text: typeof value === "string" ? value : JSON.stringify(value) });
const file = (name: string, content = "PK\u0003\u0004"): ImportSource => ({ name, kind: "auto", file: new File([content], name), text: "" });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Answers each request with the next of `answers`, and remembers what was sent. */
function server(...answers: (object | [status: number, body: object, headers?: Record<string, string>])[]) {
  const sent: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url: `${init.method} ${url}`, body: init.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(String(init.body ?? "null")) });
    const answer = answers.shift() ?? {}, [status, body, headers] = Array.isArray(answer) ? answer : [200, answer];
    return new Response(JSON.stringify(body), { status, headers });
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
    expect(recognizeText(text("-- Turn 1 --\nThe gate opens."))).toEqual({ type: "external", sourceKind: "story_text" });
    expect(recognizeText(text("A city of glass."))).toEqual({ type: "external", sourceKind: "auto" });
    expect(recognizeText({ kind: "world_text", text: "A city of glass." })).toEqual({ type: "external", sourceKind: "world_text" });
  });

  it("says what is wrong with something else", () => {
    expect(() => recognizeText(text("  "))).toThrow("There is no text in it.");
    expect(() => recognizeText(text("GIF\0\0"))).toThrow("This file has no text that can be read.");
    expect(() => recognizeText(text('{"world": {'))).toThrow("A part may be missing at the end.");
    expect(() => recognizeText(text({ name: "package" }))).toThrow("This is not a world, a campaign or an export that can be imported.");
  });
});

describe("checking and importing", () => {
  const watch: ImportWatcher = { signal: new AbortController().signal, progress: () => undefined, waiting: () => undefined };
  const archive = {
    previewToken: "token", warnings: [], campaign: { title: "The faded mirror", acceptedTurnCount: 7, selectedCharacter: { id: "mara", name: "Mara" } }, world: { title: "Glass Atlas", versionNumber: 2 },
    chronicle: { memoryCount: 9, summaryCount: 1 }, assets: { originalCount: 3 }, destination: { operation: "create_world" }
  };
  const result = { worldId: "world-1", campaignId: "campaign-1", duplicate: false, stats: { turnCount: 7, memoryCount: 9, assetCount: 3 } };

  it("imports a campaign backup with the token of the check, without sending the file again", async () => {
    const sent = server({ ...archive, destination: { operation: "attach_existing_world_version" } }, result);
    const checked = await checkImport(file("backup.zip"), { ...choices, worldVersionId: VERSION }, watch);
    expect(checked).toMatchObject({ title: "The faded mirror", ready: true, asks: { destination: "optional" } });
    expect(checked.facts).toContainEqual(["Goes into", "The world you chose"]);
    const done = await checked.run(choices, watch), destination = { kind: "existing_world_version", worldVersionId: VERSION };
    expect(sent.map(({ url }) => url)).toEqual(["POST /api/v1/imports/campaign-archive/preview", "POST /api/v1/imports/campaign-archive"]);
    expect(JSON.parse(sent[0]!.body.destination)).toEqual(destination);
    expect(sent[1]!.body).toEqual({ previewToken: "token", destination });
    expect(done).toEqual({ worldId: "world-1", campaignId: "campaign-1", message: "The campaign is imported: 7 turns, 9 Chronicle memories, 3 images." });
  });

  it("reads an older .story file as text, but not a .zip file that is something else", async () => {
    const sent = server({ kind: "campaign", title: "Night watch", valid: true, duplicate: true, counts: { turns: 1, estimatedHistoryTokens: 1200 }, warnings: [] }, { ...result, duplicate: true });
    const story = { world: { title: "Harbor" }, turns: [{}] }, checked = await checkImport(file("old.story", JSON.stringify(story)), choices, watch);
    expect(checked.facts).toContainEqual(["Story", `1 turn, about ${(1200).toLocaleString()} tokens`]);
    expect(checked.notes).toEqual(["It was imported before. Importing it again opens the one you have."]);
    await expect(checked.run(choices, watch)).resolves.toMatchObject({ message: "This campaign was already here, so nothing was added." });
    expect(sent.at(-1)).toEqual({ url: "POST /api/v1/imports/legacy-story", body: { sourceName: "old.story", story } });
    expect(sent).toHaveLength(2);
    server([400, { error: "archive-format-unrecognized", code: "archive-format-unrecognized", message: "Not an archive." }]);
    for (const content of [undefined, "no zip at all"]) await expect(checkImport(file("photos.zip", content), choices, watch)).rejects.toThrow("This .zip file is not a campaign backup.");
  });

  it("keeps the character of a story that goes into another world", async () => {
    const sent = server({ valid: true, counts: {} });
    await checkImport(text({ world: {}, turns: [] }), { ...choices, worldVersionId: VERSION }, watch);
    expect(sent[0]!.body).toMatchObject({ targetWorldVersionId: VERSION, characterStrategy: "preserve_source" });
  });

  it("imports an exported world", async () => {
    const sent = server({ title: "Glass Atlas", duplicate: false, counts: { entities: 2, relationships: 1, triggers: 0 }, warnings: ["One picture is missing."] }, { worldId: "world-1", duplicate: false });
    const checked = await checkImport(text({ format: "infinite-quest-world" }), choices, watch);
    expect(checked).toMatchObject({ ready: true, asks: {}, notes: ["One picture is missing."] });
    expect(checked.facts).toContainEqual(["Canon", "2 entities, 1 relationship"]);
    await expect(checked.run(choices, watch)).resolves.toMatchObject({ worldId: "world-1", message: expect.stringContaining("one published version and a draft") });
    expect(sent[1]!.url).toBe("POST /api/v1/imports/world");
  });

  it("shows what an Infinite Worlds world keeps and which characters are unfinished", async () => {
    server({
      kind: "world_json", valid: true, title: "Lantern Canal", duplicate: false, warnings: [], counts: { entities: 0, relationships: 0, triggers: 2 }, source: { original: "kept", kept: ["design notes"], unknown: ["harbourBells"] },
      characters: [{ name: "Mira", completeness: { level: "complete", missing: [] } }, { name: "Tobin", completeness: { level: "needs_expansion", missing: ["personality", "motivation"] } }, { name: "Ansel", completeness: { level: "name_only", missing: [] } }]
    }, { kind: "world", worldId: "world-1", duplicate: false });
    const checked = await checkImport(text({ possibleCharacters: [] }), choices, watch);
    expect(checked.characters).toEqual(["Mira", "Tobin: no personality or motivation yet", "Ansel: only a name"]);
    expect(checked.notes).toEqual(["Kept with the world, but not used by stories: design notes.", "Not recognized, but kept with the world: harbourBells.", "Import the story text afterwards to get the campaign."]);
    await expect(checked.run(choices, watch)).resolves.toMatchObject({ message: "The world is imported. 2 characters are not finished. Each one is marked in the world editor." });
  });

  it("asks for the world of a story text without a request, then for its character", async () => {
    const nothing = server(), story = text("-- Turn 1 --\nOutcome\n-- Turn 2 --\nOutcome");
    await expect(checkImport(story, choices, watch)).resolves.toMatchObject({ facts: [["Contains", "A story, without its world"], ["Story", "2 turns"]], asks: { destination: "required", lastTurn: true } });
    expect(nothing).toHaveLength(0);

    const cast = [{ id: "mira", name: "Mira" }, { id: "tobin", name: "Tobin" }];
    const sent = server({ kind: "story_text", valid: false, title: "Night watch", counts: { turns: 2 }, diagnostics: ["A turn has no action."], warnings: ["Choose the playable character."], selectedCharacterId: null, characters: cast },
      { ...result, kind: "campaign" }, { enabled: true }, { turns: [{ id: "turn-1" }, { id: "turn-2", imagePrompt: "A lantern" }] }, {});
    const now = { ...choices, worldVersionId: VERSION }, checked = await checkImport(story, now, watch);
    expect(checked).toMatchObject({ ready: true, notes: ["A turn has no action."], asks: { character: { options: cast, selected: "" } } });
    await expect(checked.run({ ...now, characterId: "tobin", illustrateLastTurn: true, writeLastChoices: true, providerId: PROVIDER }, watch)).resolves.toMatchObject({ message: expect.stringMatching(/The last turn is being illustrated\.$/u) });
    expect(sent[0]!.body).toMatchObject({ sourceKind: "story_text", targetWorldVersionId: VERSION, enrichFinalTurn: false });
    expect(sent[1]!.body).toMatchObject({ targetWorldVersionId: VERSION, selectedCharacterId: "tobin", enrichFinalTurn: true, providerProfileId: PROVIDER });
    expect(sent.at(-1)!.url).toBe("POST /api/v1/turns/turn-2/illustrations");
  });

  it("sends a request again when the server takes no more for the moment", async () => {
    vi.useFakeTimers();
    const refused: [number, object, Record<string, string>] = [429, { code: "request_rate_limited", message: "Try again shortly." }, { "Retry-After": "40" }], waiting = vi.fn();
    const sent = server(refused, refused, { title: "Glass Atlas", counts: {} }), checked = checkImport(text({ format: "infinite-quest-world" }), choices, { ...watch, waiting });
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(39_000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(checked).resolves.toMatchObject({ title: "Glass Atlas" });
    expect(waiting).toHaveBeenCalledTimes(2);

    const leaving = new AbortController();
    server(refused);
    const left = expect(checkImport(text({ format: "infinite-quest-world" }), choices, { ...watch, signal: leaving.signal })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    leaving.abort();
    await left;
  });

  it("does not lose a finished import when its picture fails", async () => {
    server({ kind: "story_text", valid: true, counts: { turns: 1 }, characters: [] }, { ...result, kind: "campaign" }, [503, { message: "No image provider." }]);
    const now = { ...choices, worldVersionId: VERSION, illustrateLastTurn: true }, checked = await checkImport(text("-- Turn 1 --"), now, watch);
    await expect(checked.run(now, watch)).resolves.toMatchObject({ campaignId: "campaign-1", message: expect.stringContaining("The last turn was not illustrated: No image provider.") });
  });

  it("follows a world that the text provider writes", async () => {
    vi.useFakeTimers();
    let finish!: (value: Response) => void;
    server({ kind: "cyoa_json", valid: true, requiresProvider: true, warnings: [], counts: { topLevelTitle: "The old road", layer1ChaptersCount: 3 } });
    const checked = await checkImport(text({ info: {}, chapters: {} }), choices, watch), seen: unknown[] = [];
    expect(checked).toMatchObject({ title: "The old road", ready: true, asks: { provider: true } });
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
      asked.push(url);
      if (init.method === "GET") return Promise.resolve(new Response(JSON.stringify({ progressPercent: 40, message: "Writing the characters" })));
      expect(JSON.parse(String(init.body))).toMatchObject({ providerProfileId: PROVIDER, model: "big", sourceKind: "cyoa_json" });
      return new Promise<Response>((resolve) => { finish = resolve; });
    }));
    const running = checked.run({ ...choices, providerId: PROVIDER, model: "big" }, { ...watch, progress: (percent, message) => seen.push([percent, message]) });
    await vi.advanceTimersByTimeAsync(1100);
    expect(seen).toEqual([[40, "Writing the characters"]]);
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
    const check = vi.fn(async (_source: ImportSource, _choices: ImportChoices, _watcher: ImportWatcher) => checked());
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
    expect(element.querySelector(".import-found h4")!.textContent).toBe("The faded mirror");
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
    const run = vi.fn(async (_choices: ImportChoices, _watcher: ImportWatcher) => ({ message: "Imported.", worldId: "world-1" }));
    check.mockImplementation(async (_source, { providerId }) => checked({ ready: Boolean(providerId), asks: { provider: true }, run }));
    paste("A world to write");
    await vi.waitFor(() => expect(go.disabled).toBe(false));
    expect(options("provider")).toEqual(["Writer"]);
    await vi.waitFor(() => expect(options("model")).toEqual(["The usual one: small", "Big model"]));
    change("model", "big");
    expect(field("model").hidden).toBe(false);
    go.click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.lastCall![0]).toMatchObject({ providerId: PROVIDER, model: "big" });
    // The server counts every look at the source.
    expect(check).toHaveBeenCalledOnce();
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

  it("keeps the chosen world when a check fails, and asks for a character before importing", async () => {
    const { element, paste, check, change, go, field, options, status } = open(), cast = { options: [{ id: "mira", name: "Mira" }, { id: "tobin", name: "Tobin" }], selected: "" };
    check.mockImplementation(async (_source, { worldVersionId }) => checked({ asks: { destination: "required", lastTurn: true, ...(worldVersionId ? { character: cast } : {}) } }));
    paste("A story text");
    await vi.waitFor(() => expect(status.textContent).toBe("Choose the world it goes into."));
    await vi.waitFor(() => expect(options("world")).toHaveLength(2));
    check.mockRejectedValueOnce(new Error("The server is not there."));
    change("world", "world-1");
    await vi.waitFor(() => expect(status.textContent).toBe("The server is not there."));
    expect(field("world").hidden).toBe(false);
    expect(go.disabled).toBe(true);
    [...element.querySelectorAll<HTMLElement>("wa-button")].find((item) => item.textContent === "Check again")!.click();
    await vi.waitFor(() => expect(status.textContent).toBe("Choose the player character of this story."));
    expect(check.mock.lastCall![1]).toMatchObject({ worldVersionId: "version-2" });
    const looks = check.mock.calls.length;
    change("character", "tobin");
    change("illustrate-last", true);
    expect(go.disabled).toBe(false);
    expect(check).toHaveBeenCalledTimes(looks);
  });

  it("ignores the answer for a source that was replaced", async () => {
    const { element, paste, check, status } = open();
    let late!: (value: CheckedImport) => void;
    check.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    paste("The first");
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    paste("The second");
    await vi.waitFor(() => expect(status.textContent).toBe("Ready to import."));
    late(checked({ title: "The first" }));
    await Promise.resolve();
    expect(element.querySelector(".import-found h4")!.textContent).toBe("The faded mirror");
  });

  it("offers a story that is still in the browser", async () => {
    const { element, check, field } = open({ browserStory: () => JSON.stringify({ world: { title: "Harbor" }, turns: [{}, {}] }) });
    const button = [...element.querySelectorAll<HTMLElement>("wa-button")].find((item) => item.textContent!.startsWith("Import the story in this browser"))!;
    expect(button.textContent).toBe("Import the story in this browser: “Harbor”, 2 turns");
    field("kind").value = "world_json";
    button.click();
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    expect(check.mock.lastCall![0]).toMatchObject({ name: "browser-local-storage.story", kind: "auto" });
  });
});
