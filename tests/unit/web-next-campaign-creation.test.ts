import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { openCreateCampaign, type CampaignWorldVersion, type CreateCampaignPorts } from "../../apps/web-next/src/campaigns/create-campaign.js";
import { installDialogs } from "../helpers/dialogs.js";

type Control = HTMLElement & { value: string | null; checked: boolean; disabled: boolean };
const id = (last: number) => `11111111-1111-4111-8111-${String(last).padStart(12, "0")}`;
const harbor: CampaignWorldVersion = { worldId: id(1), worldTitle: "Harbor", worldVersionId: id(2), versionNumber: 3 };
const forest: CampaignWorldVersion = { worldId: id(3), worldTitle: "Forest", worldVersionId: id(4), versionNumber: 1 };
const candidate = (name: string, extra: object = {}) => ({ id: name.toLowerCase(), name, campaignUse: "supporting", startingCastDefault: false, alwaysInContext: false, role: "", summary: "", ...extra });
const ready = (names: string[], startingCastCandidates: object[] = []) => ({ characters: names.map((name) => ({ id: name.toLowerCase(), name, rpgStatCount: 0, defaultTriggerCount: 0 })), startingCastCandidates, readiness: { ready: true, issues: [] } });
const created = (extra: object = {}) => ({ id: id(9), title: "Night watch", skippedStartingCast: [], ...extra });

function open(versions: readonly CampaignWorldVersion[], overrides: Record<string, unknown> = {}) {
  const { document, window } = parseHTML("<html><body><button>Open</button></body></html>");
  installDialogs(document as unknown as Document);
  const ports = {
    playableCharacters: vi.fn(async (_version: string) => ready(["Iven"])), create: vi.fn(async (_request: object) => created()),
    capabilities: vi.fn(async () => ({ castPresets: true, castContext: true })), defaultPlayMode: vi.fn(async () => "flexible_scene"),
    narratorState: vi.fn(async () => undefined), go: vi.fn(), ...overrides
  };
  openCreateCampaign(document as unknown as Document, versions, null, ports as unknown as CreateCampaignPorts);
  const dialog = document.querySelector<HTMLElement>("dialog.create-campaign")!;
  const field = (name: string) => dialog.querySelector<Control>(`[data-campaign-field="${name}"]`)!;
  const button = (label: string, root: ParentNode = document) => [...root.querySelectorAll<Control>("wa-button")].find((item) => item.textContent === label && !item.classList.contains("app-dialog__close"))!;
  const set = (control: Control, value: string, event = "change") => { control.value = value; control.dispatchEvent(new window.Event(event, { bubbles: true })); };
  const tick = (label: string, on: boolean) => {
    const box = [...dialog.querySelectorAll<Control>(".starting-cast wa-checkbox")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label)!;
    box.checked = on; box.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  return { document, dialog, ports, field, button, set, tick, notice: () => dialog.querySelector(".starting-cast-notice")!.textContent!, status: () => dialog.querySelector(".create-campaign-status")!.textContent!,
    rows: () => [...dialog.querySelectorAll<HTMLElement>(".starting-cast-row")].filter((row) => !row.hidden).map((row) => row.querySelector("wa-checkbox")!.textContent),
    loaded: () => vi.waitFor(() => expect(button("Create and start").disabled).toBe(false)) };
}

describe("creating a campaign", () => {
  it("starts the story with the only character, the player's default play mode and the chosen cast", async () => {
    const view = open([harbor], { playableCharacters: vi.fn(async () => ready(["Iven"], [candidate("Sera", { startingCastDefault: true, role: "Guide" }), candidate("Tobin"), candidate("Iven", { campaignUse: "both", startingCastDefault: true })])) });
    expect(view.dialog.textContent).toContain("Harbor · Version 3");
    expect(view.field("world")).toBeNull();
    await view.loaded();
    expect(view.field("character").value).toBe("iven");
    // The player character is not offered as a companion of their own.
    expect(view.rows()).toEqual(["Sera · Guide", "Tobin"]);
    expect(view.notice()).toContain("1 of 30 selected.");
    view.tick("Always include Sera", true);
    view.tick("Tobin", true);
    view.set(view.field("title"), "  Night watch ", "input");
    view.button("Create and start").click();
    await vi.waitFor(() => expect(view.ports.go).toHaveBeenCalledWith(`/app/story/${id(9)}`));
    expect(view.ports.create.mock.calls[0]![0]).toMatchObject({ worldVersionId: harbor.worldVersionId, title: "Night watch", selectedCharacterId: "iven", turnControlStyle: "flexible_scene", characterTracking: "track_and_use",
      startingCast: [{ characterId: "sera", alwaysInContext: true }, { characterId: "tobin", alwaysInContext: false }] });
  });

  it("keeps the character that is chosen while the installation is still being asked", async () => {
    let answer!: (value: object) => void;
    const view = open([harbor, forest], { playableCharacters: vi.fn(async () => ready(["Iven", "Mara"], [candidate("Sera")])), capabilities: vi.fn(() => new Promise((resolve) => { answer = resolve; })) });
    view.set(view.field("world"), harbor.worldVersionId);
    answer({ castPresets: false, castContext: false });
    await view.loaded();
    view.set(view.field("character"), "mara");
    expect(view.ports.playableCharacters).toHaveBeenCalledTimes(1);
    expect(view.field("character").value).toBe("mara");
    // Choosing a character does not replace the reason with a statement about the world.
    expect(view.notice()).toBe("A starting cast is not available on this installation.");
  });

  it("creates without starting, and opens the campaign's page", async () => {
    const view = open([harbor]);
    await view.loaded();
    view.set(view.field("title"), "Night watch", "input");
    view.button("Create only").click();
    await vi.waitFor(() => expect(view.ports.go).toHaveBeenCalledWith(`/app/campaigns/${id(9)}/overview`));
  });

  it("sends nothing without a title and a character, and says what is missing", async () => {
    const view = open([harbor], { playableCharacters: vi.fn(async () => ready(["Iven", "Mara"])) });
    await view.loaded();
    view.button("Create only").click();
    expect(view.field("title").textContent).toBe("Give the campaign a title.");
    expect(view.field("character").querySelector("[data-field-error]")!.textContent).toBe("Choose who the player is.");
    view.set(view.field("title"), "Night watch", "input");
    view.set(view.field("character"), "mara");
    expect(view.dialog.querySelector("[aria-invalid]")).toBeNull();
    expect(view.ports.create).not.toHaveBeenCalled();
  });

  it("reads the characters of the chosen world, and ignores an answer that comes too late", async () => {
    let late!: (value: unknown) => void;
    const view = open([harbor, forest], { playableCharacters: vi.fn((version: string) => version === harbor.worldVersionId ? new Promise((resolve) => { late = resolve; }) : Promise.resolve(ready(["Wren"]))) });
    await vi.waitFor(() => expect(view.notice()).toBe("Choose a world to see its characters."));
    expect(view.ports.playableCharacters).not.toHaveBeenCalled();
    view.set(view.field("world"), harbor.worldVersionId);
    view.set(view.field("world"), forest.worldVersionId);
    await view.loaded();
    late(ready(["Iven"]));
    await Promise.resolve();
    expect(view.field("character").value).toBe("wren");
  });

  it("explains a version that cannot start a campaign, and offers another try after a failed request", async () => {
    const playableCharacters = vi.fn().mockRejectedValueOnce(new Error("The server did not answer.")).mockResolvedValueOnce({ ...ready([]), readiness: { ready: false, issues: [{ message: "Add a playable character." }] } });
    const view = open([harbor], { playableCharacters });
    await vi.waitFor(() => expect(view.field("character").textContent).toContain("The server did not answer."));
    expect(view.button("Load characters again").hidden).toBe(false);
    view.button("Load characters again").click();
    await vi.waitFor(() => expect(view.field("character").textContent).toContain("Add a playable character."));
    expect(view.button("Load characters again").hidden).toBe(true);
    expect(view.button("Create only").disabled).toBe(true);
  });

  it("stops at 30 characters and makes room when the player character changes", async () => {
    const cast = Array.from({ length: 31 }, (_, index) => candidate(`Guest ${index + 1}`, { startingCastDefault: true }));
    const view = open([harbor], { playableCharacters: vi.fn(async () => ready(["Iven", "Mara"], [candidate("Mara", { campaignUse: "both", startingCastDefault: true }), ...cast])) });
    await view.loaded();
    expect(view.notice()).toContain("30 of 30 selected. Clear a selection to choose another. Some characters were left out at the limit of 30.");
    view.set(view.field("character"), "mara");
    expect(view.notice()).toContain("29 of 30 selected.");
    view.tick("Guest 31", true);
    view.set(view.field("character"), "iven");
    expect(view.notice()).toContain("Mara was left out because 30 characters are already selected.");
  });

  it("stays open and explains it when characters were left out", async () => {
    const view = open([harbor], {
      playableCharacters: vi.fn(async () => ready(["Iven"], [candidate("Sera", { startingCastDefault: true }), candidate("Tobin", { startingCastDefault: true })])),
      create: vi.fn(async () => created({ skippedStartingCast: [{ characterId: "sera", name: "Sera", aliases: [], reason: "invalid_name" }, { characterId: "tobin", name: "Tobin", aliases: ["The"], reason: "invalid_alias" }] })),
      narratorState: vi.fn(async () => "enrollment_missing")
    });
    await view.loaded();
    view.set(view.field("title"), "Night watch", "input");
    view.button("Create and start").click();
    await vi.waitFor(() => expect(view.button("Open story")).toBeTruthy());
    expect(view.status()).toContain("Sera was left out because the name cannot be used. Tobin is in the campaign without these aliases: The.");
    expect(view.dialog.querySelector("form a")!.getAttribute("href")).toContain(`campaignId=${id(9)}`);
    expect(view.ports.go).not.toHaveBeenCalled();
    view.button("Open story").click();
    expect(view.ports.go).toHaveBeenCalledWith(`/app/story/${id(9)}`);
  });

  it("keeps the choices after a failure, and asks before they are thrown away", async () => {
    const view = open([harbor], { create: vi.fn(async () => { throw new Error("The title is taken."); }) });
    await view.loaded();
    view.set(view.field("title"), "Night watch", "input");
    view.button("Create only").click();
    await vi.waitFor(() => expect(view.status()).toBe("The title is taken."));
    expect(view.button("Create only").disabled).toBe(false);
    view.button("Cancel", view.dialog).click();
    const question = view.document.querySelector<HTMLElement>("dialog.confirm-action")!;
    expect(question.textContent).toContain("Discard this campaign?");
    view.button("Cancel", question).click();
    expect(view.dialog.hasAttribute("open")).toBe(true);
    view.button("Cancel", view.dialog).click();
    view.button("Discard").click();
    await vi.waitFor(() => expect(view.dialog.isConnected).toBe(false));
  });

  it("closes without a question while nothing was entered", async () => {
    const view = open([harbor]);
    await view.loaded();
    view.button("Cancel", view.dialog).click();
    expect(view.dialog.isConnected).toBe(false);
  });
});
