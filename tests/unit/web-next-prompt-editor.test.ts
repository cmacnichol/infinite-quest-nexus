import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { promptTemplateOverrideSchema } from "../../packages/contracts/src/index.js";
import { mountPromptEditor } from "../../apps/web-next/src/settings/prompt-editor.js";
import type { PromptSettingsApi } from "../../apps/web-next/src/settings/owner-settings-api.js";
import { installDialogs, openQuestion } from "../helpers/dialogs.js";

type Control = HTMLElement & { value: string; disabled: boolean };
type Template = Awaited<ReturnType<PromptSettingsApi["list"]>>["templates"][number];
const template = (key: string, changes: Partial<Template> = {}): Template => ({
  key, title: `Prompt ${key}`, category: "Story Engine", description: `What ${key} is for.`, variables: ["world"], maxLength: 10_000, campaignOverrideAllowed: true,
  effectiveSource: "shipped", effectiveContent: `Text of ${key}`, compatibility: { acknowledged: true, requiredShapeVersion: "v2", requiredShapePreview: "{ \"narration\": \"…\" }" }, ...changes
});
const story = template("story_system"), picture = template("image_prompt", { category: "Illustrations", variables: [], compatibility: null }), importing = template("import_world", { category: "Imports", campaignOverrideAllowed: false });

async function openEditor(changes: Partial<Record<keyof PromptSettingsApi, unknown>> = {}, options: { campaignId?: string; promptKey?: string } = {}) {
  const { document, window } = parseHTML("<html><body><div id=app></div></body></html>");
  installDialogs(document as unknown as Document);
  const replaceState = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: new URL("https://nexus.test/app/settings?section=prompts") });
  Object.defineProperty(window, "history", { configurable: true, value: { replaceState } });
  let stored = [story, picture, importing];
  const change = (key: string, next: Partial<Template>) => ({ library: { templates: stored = stored.map((item) => item.key === key ? { ...item, ...next } : item) } });
  const ports = {
    list: vi.fn(async () => ({ templates: stored })),
    save: vi.fn(async ({ key, scope, content }: { key: string; scope: "application" | "campaign"; content: string }) => change(key, { effectiveSource: scope, effectiveContent: content })),
    reset: vi.fn(async ({ key }: { key: string }) => change(key, { effectiveSource: "shipped", effectiveContent: `Text of ${key}` })),
    preview: vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({ sections: [{ label: "Instructions", role: "system", content: "Write a turn." }], estimatedTokens: 1200, unresolvedVariables: ["wrold"] })), ...changes
  };
  const root = document.querySelector<HTMLElement>("#app")!, unsaved = vi.fn();
  const editor = mountPromptEditor(root, ports as never, { ...options, unsaved });
  const find = (selector: string) => root.querySelector<Control>(selector)!, send = (element: Element, name: string) => element.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
  const button = (label: string) => [...root.querySelectorAll<Control>("wa-button")].find((item) => item.textContent === label)!, status = () => find(".prompt-editor-status").textContent;
  const text = () => find("wa-textarea"), link = (key: string) => find(`a[data-prompt-key="${key}"]`);
  await vi.waitFor(() => expect(status()).not.toBe("Loading the prompts…"));
  return {
    document: document as unknown as Document, root, editor, ports, unsaved, replaceState, find, send, button, status, text, link,
    type(value: string) { text().value = value; send(text(), "input"); }, submit: () => send(find("form"), "submit"),
    question: () => openQuestion(document as unknown as Document), open: () => find("form h3").textContent,
    listed: () => [...root.querySelectorAll("nav a")].map((item) => item.getAttribute("data-prompt-key"))
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("prompt editor", () => {
  it("says in words why a prompt was refused before it was sent", async () => {
    const page = await openEditor({ save: vi.fn(async ({ content }: { content: string }) => { promptTemplateOverrideSchema.parse({ key: "story_system", scope: "application", content }); }) });
    page.type("Write for {{hero}}.");
    page.submit();
    await vi.waitFor(() => expect(page.status()).toBe("Unknown prompt variables: {{hero}}."));
    expect(page.text().value).toBe("Write for {{hero}}.");
  });

  it("lists the prompts by what they are for, and opens the one of the address", async () => {
    const page = await openEditor({}, { promptKey: "image_prompt" });
    expect([...page.root.querySelectorAll("nav h3")].map((heading) => heading.textContent)).toEqual(["Story Engine", "Illustrations", "Imports"]);
    expect(page.open()).toBe("Prompt image_prompt");
    expect(page.link("image_prompt").getAttribute("aria-current")).toBe("true");
    expect([page.text().value, page.find(".prompt-editor-warning").hidden, page.find("form details").hidden]).toEqual(["Text of image_prompt", true, true]);
    page.find("wa-input").value = "import";
    page.send(page.find("wa-input"), "input");
    expect(page.listed()).toEqual(["import_world"]);
    page.find("wa-input").value = "nothing like it";
    page.send(page.find("wa-input"), "input");
    expect(page.find("nav").textContent).toBe("No prompt fits this search.");
    page.editor.dispose();
    expect(page.root.childElementCount).toBe(0);
  });

  it("asks before another prompt replaces a changed text, and remembers the open one in the address", async () => {
    const page = await openEditor();
    expect(page.open()).toBe("Prompt story_system");
    page.type("My own text");
    page.link("image_prompt").click();
    expect(page.question()?.title).toBe("Discard your changes to this prompt?");
    page.question()!.cancel();
    await settle();
    expect([page.open(), page.text().value]).toEqual(["Prompt story_system", "My own text"]);
    page.link("image_prompt").click();
    page.question()!.confirm();
    await vi.waitFor(() => expect(page.open()).toBe("Prompt image_prompt"));
    expect(page.replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/app/settings?section=prompts&prompt=image_prompt");
    expect(page.unsaved).toHaveBeenLastCalledWith(expect.anything(), false);
    page.editor.dispose();
  });

  it("saves a changed text as the player's default", async () => {
    const page = await openEditor();
    expect([page.button("Save prompt").disabled, page.button("Discard edits").hidden, page.button("Restore shipped default").disabled]).toEqual([true, true, true]);
    page.type("My own text");
    expect(page.unsaved).toHaveBeenLastCalledWith(expect.anything(), true);
    page.submit();
    await vi.waitFor(() => expect(page.status()).toContain("Prompt saved."));
    expect(page.ports.save).toHaveBeenCalledExactlyOnceWith({ key: "story_system", scope: "application", content: "My own text" }, expect.any(AbortSignal));
    expect(page.link("story_system").textContent).toContain("Your default");
    expect([page.button("Save prompt").disabled, page.button("Restore shipped default").disabled]).toEqual([true, false]);
    page.editor.dispose();
  });

  it("keeps what is typed while a save is on its way, and everything when it fails", async () => {
    let answer!: (value: unknown) => void;
    const save = vi.fn().mockRejectedValueOnce(new Error("The database is away.")).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const page = await openEditor({ save });
    page.type("First");
    page.submit();
    await vi.waitFor(() => expect(page.status()).toBe("The database is away."));
    expect([page.text().value, page.button("Save prompt").disabled]).toEqual(["First", false]);
    page.submit();
    page.submit();
    page.type("First and second");
    answer({ library: { templates: [{ ...story, effectiveSource: "application", effectiveContent: "First" }, picture, importing] } });
    await vi.waitFor(() => expect(page.status()).toBe("Prompt saved. You have further unsaved changes."));
    expect(save).toHaveBeenCalledTimes(2);
    expect(page.text().value).toBe("First and second");
    page.button("Discard edits").click();
    expect(page.text().value).toBe("First");
    page.editor.dispose();
  });

  it("lets an unchanged text be saved again when the rules around it changed", async () => {
    const page = await openEditor({ list: async () => ({ templates: [template("story_system", { effectiveSource: "application", compatibility: { ...story.compatibility!, acknowledged: false } })] }) });
    expect(page.text().getAttribute("hint")).toBe("This text was saved for earlier rules. Save it again before a turn can use it.");
    expect(page.button("Save prompt").disabled).toBe(false);
    page.submit();
    await vi.waitFor(() => expect(page.ports.save).toHaveBeenCalledOnce());
    page.editor.dispose();
  });

  it("restores the shipped text, and the defaults in every campaign, only after a question", async () => {
    const page = await openEditor({ list: async () => ({ templates: [template("story_system", { effectiveSource: "application", effectiveContent: "Mine" })] }) });
    page.button("Reset all campaigns to my default").click();
    expect(page.question()?.text).toContain("What is already queued keeps the prompt it has.");
    page.question()!.confirm();
    await vi.waitFor(() => expect(page.status()).toBe("All campaigns now use your default for “Prompt story_system”."));
    expect(page.ports.reset).toHaveBeenLastCalledWith({ key: "story_system", scope: "application", allCampaigns: true }, expect.any(AbortSignal));

    page.button("Restore shipped default").click();
    page.question()!.cancel();
    await settle();
    expect(page.ports.reset).toHaveBeenCalledOnce();
    page.button("Restore shipped default").click();
    page.question()!.confirm();
    await vi.waitFor(() => expect(page.text().value).toBe("Text of story_system"));
    expect(page.ports.reset).toHaveBeenLastCalledWith({ key: "story_system", scope: "application" }, expect.any(AbortSignal));
    page.editor.dispose();
  });

  it("edits only what a campaign may have of its own", async () => {
    // The server answers a change with all prompts, also with those that a campaign cannot have.
    const campaignId = "11111111-1111-4111-8111-111111111111", page = await openEditor({}, { campaignId });
    expect(page.ports.list).toHaveBeenCalledWith(campaignId, expect.any(AbortSignal));
    expect(page.listed()).toEqual(["story_system", "image_prompt"]);
    expect(page.button("Reset all campaigns to my default").hidden).toBe(true);
    page.type("For this one");
    page.submit();
    await vi.waitFor(() => expect(page.link("story_system").textContent).toContain("Only this campaign"));
    expect(page.listed()).toEqual(["story_system", "image_prompt"]);
    expect(page.ports.save).toHaveBeenCalledWith({ key: "story_system", scope: "campaign", campaignId, content: "For this one" }, expect.any(AbortSignal));
    page.button("Preview sample request").click();
    await vi.waitFor(() => expect(page.find(".prompt-editor-preview h5")).not.toBeNull());
    expect(page.ports.preview).toHaveBeenCalledWith({ key: "story_system", content: "For this one", campaignId }, expect.any(AbortSignal));
    page.button("Use my default").click();
    page.question()!.confirm();
    await vi.waitFor(() => expect(page.status()).toBe("This campaign now uses your default."));
    page.editor.dispose();
  });

  it("takes its open question away with it", async () => {
    const page = await openEditor();
    page.button("Reset all campaigns to my default").click();
    expect(page.question()!.title).toBe("Reset “Prompt story_system” in all campaigns?");
    page.editor.dispose();
    expect(page.question()).toBeNull();
    expect(page.ports.reset).not.toHaveBeenCalled();
  });

  it("shows a sample request, and follows the text", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const page = await openEditor();
      page.button("Preview sample request").click();
      await vi.waitFor(() => expect(page.find(".prompt-editor-preview").textContent).toContain("About 1,200 tokens, with sample data. It is not sent to a provider. These names are not known: {{wrold}}."));
      expect(page.ports.preview).toHaveBeenLastCalledWith({ key: "story_system", content: "Text of story_system" }, expect.any(AbortSignal));
      page.type("a");
      page.type("ab");
      await vi.advanceTimersByTimeAsync(250);
      expect(page.ports.preview).toHaveBeenCalledTimes(2);
      expect(page.ports.preview.mock.calls[1]![0]).toMatchObject({ content: "ab" });
      page.button("Hide sample request").click();
      expect(page.find(".prompt-editor-preview").hidden).toBe(true);
      page.editor.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("says when the prompts cannot be read, and tries again", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ templates: [story] });
    const page = await openEditor({ list });
    expect(page.status()).toBe("The prompts could not be loaded. offline");
    page.button("Try again").click();
    await vi.waitFor(() => expect(page.open()).toBe("Prompt story_system"));
    expect(page.status()).toBe("");
    page.editor.dispose();
  });
});
