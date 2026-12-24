import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { mountShellMenus } from "../../apps/web-next/src/app-shell-menus.js";
import { mountPointOfViewSelector } from "../../apps/web-next/src/characters/point-of-view-selector.js";
import {
  BUTTON_SELECTOR, createButton, createCheckbox, createField, createRadioGroup, createSelect, fieldError, holdControls, readCursor, restoreCursor, setFieldError, setRadioOption, setSelectOptions
} from "../../apps/web-next/src/ui/controls.js";
import { createFileField } from "../../apps/web-next/src/ui/file-field.js";

function page() {
  const { document, window } = parseHTML("<html><body></body></html>");
  return { document, event: (name: string, detail?: object) => new window.CustomEvent(name, { bubbles: true, detail }) };
}

describe("standard controls", () => {
  it("gives every kind of button its look, and submits only when asked to", () => {
    const { document } = page(), click = vi.fn();
    const look = (button: HTMLElement) => [button.getAttribute("variant"), button.getAttribute("appearance"), button.getAttribute("type")];
    expect(look(createButton(document, "Save", { kind: "primary", submit: true }))).toEqual(["brand", "accent", "submit"]);
    expect(look(createButton(document, "Cancel"))).toEqual(["neutral", "outlined", "button"]);
    expect(look(createButton(document, "More", { kind: "quiet" }))).toEqual(["neutral", "plain", "button"]);
    expect(look(createButton(document, "Delete", { kind: "danger" }))).toEqual(["danger", "outlined", "button"]);
    const button = createButton(document, "<b>Go</b>", { onClick: click });
    button.click();
    expect(click).toHaveBeenCalledOnce();
    expect(button.querySelector("b")).toBeNull();
  });

  it("names a file field, explains it, and hands over the chosen file", () => {
    const { document, event } = page(), onChoose = vi.fn(), file = { name: "chapter.txt" };
    const { element, input } = createFileField(document, "Source file", { accept: ".txt", hint: "At most 1 MiB.", onChoose });
    expect(element.querySelector("label")?.getAttribute("for")).toBe(input.id);
    expect(element.querySelector(`#${input.getAttribute("aria-describedby")}`)?.textContent).toBe("At most 1 MiB.");
    expect(createFileField(document, "Other file", { accept: ".md" }).input.id).not.toBe(input.id);
    input.dispatchEvent(event("change"));
    expect(onChoose).not.toHaveBeenCalled();
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(event("change"));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(file);
  });

  it("names a field and passes its limits on", () => {
    const { document } = page();
    const name = createField(document, "Name", { value: "Mara", maxLength: 200, required: true, hint: "As in the story." }), notes = createField(document, "Notes", { rows: 4 });
    expect([name.localName, name.getAttribute("label"), name.value, name.getAttribute("maxlength"), name.hasAttribute("required"), name.getAttribute("hint")]).toEqual(["wa-input", "Name", "Mara", "200", true, "As in the story."]);
    expect([notes.localName, notes.getAttribute("rows"), notes.getAttribute("resize"), notes.value]).toEqual(["wa-textarea", "4", "auto", ""]);
  });

  it("puts what is wrong with a field in the place of its hint, and takes it away again", () => {
    const { document } = page(), name = createField(document, "Name", { hint: "As in the story." });
    setFieldError(name, "Enter a name.");
    setFieldError(name, "Too long.");
    expect([fieldError(name), name.getAttribute("aria-invalid"), name.querySelectorAll('[slot="hint"]').length]).toEqual(["Too long.", "true", 1]);
    setFieldError(name, "");
    expect([fieldError(name), name.hasAttribute("aria-invalid"), name.getAttribute("hint")]).toEqual(["", false, "As in the story."]);
  });

  it("shows a choice that can no longer be made as the placeholder", () => {
    const { document } = page(), options = [{ value: "a", label: "First" }, { value: "b", label: "Second (unavailable)", disabled: true }];
    const select = createSelect(document, "Provider", options, "a");
    expect(select.value).toBe("a");
    setSelectOptions(select, options, "b");
    expect(select.value).toBeNull();
    expect(select.getAttribute("placeholder")).toBe("Second (unavailable)");
    expect(select.querySelector('[value="b"]')?.hasAttribute("disabled")).toBe(true);
    setSelectOptions(select, options, "a");
    expect([select.value, select.hasAttribute("placeholder")]).toEqual(["a", false]);
    setFieldError(select, "Choose a provider that is ready.");
    setSelectOptions(select, options.slice(0, 1), "a");
    expect(fieldError(select)).toBe("Choose a provider that is ready.");
    expect(select.querySelectorAll("wa-option")).toHaveLength(1);
  });

  it("names a radio choice by its label and describes it with its help", () => {
    const { document } = page(), group = createRadioGroup(document, "Matching", [{ value: "strict", label: "Always ask", help: "Every passage waits for you." }, { value: "auto", label: "Automatic" }], "auto");
    const [ask, automatic] = [...group.querySelectorAll("wa-radio")];
    expect(ask!.getAttribute("aria-label")).toBe("Always ask");
    expect(ask!.querySelector("small")).toMatchObject({ id: ask!.getAttribute("aria-describedby"), textContent: "Every passage waits for you." });
    expect(automatic!.hasAttribute("aria-label")).toBe(false);
  });

  it("renames and disables one radio choice", () => {
    const { document } = page(), group = createRadioGroup(document, "Who is this?", [{ value: "same", label: "Same as…" }, { value: "new", label: "New character" }], "new");
    setRadioOption(group, "same", { label: "Same as Mara", disabled: true });
    const [same, other] = [...group.querySelectorAll("wa-radio")];
    expect([group.value, same!.textContent, same!.hasAttribute("disabled"), other!.textContent, other!.hasAttribute("disabled")]).toEqual(["new", "Same as Mara", true, "New character", false]);
  });

  it("holds every control and gives each its earlier state back", () => {
    const { document } = page(), panel = document.createElement("div");
    const save = createButton(document, "Save"), off = createButton(document, "Off", { disabled: true }), check = createCheckbox(document, "Pinned", true);
    panel.append(save, off, check);
    const release = holdControls(panel);
    expect([save.disabled, off.disabled, check.disabled]).toEqual([true, true, true]);
    release();
    expect([save.disabled, off.disabled, check.disabled]).toEqual([false, true, false]);
    expect(panel.querySelectorAll(BUTTON_SELECTOR)).toHaveLength(2);
  });

  it("puts the cursor back in the text of a field that was drawn again", () => {
    const { document } = page(), before = createField(document, "Role"), after = createField(document, "Role");
    const setSelectionRange = vi.fn(), text = { scrollTop: 0, setSelectionRange };
    Object.assign(before, { input: { selectionStart: 2, selectionEnd: 5, selectionDirection: "backward", scrollTop: 30 } }); Object.assign(after, { input: text });
    restoreCursor(after, readCursor(before));
    expect(setSelectionRange).toHaveBeenCalledWith(2, 5, "backward");
    expect(text.scrollTop).toBe(30);
    expect(readCursor(createButton(document, "Save"))).toBeNull();
  });
});

describe("header commands", () => {
  function shell() {
    const { document, event } = page();
    document.body.innerHTML = "<div id=app><div data-shell-campaign-menu></div><div data-shell-profile-menu></div></div>";
    const root = document.querySelector<HTMLElement>("#app")!, menus = mountShellMenus(root, vi.fn());
    return { root, menus, event, own: () => root.querySelector<HTMLElement & { disabled: boolean }>('[data-shell-command="characters"]') };
  }

  it("shows a command with a button of its own beside the menu, and only there", () => {
    const { root, menus, event, own } = shell(), chosen = vi.fn(), earlier = vi.fn();
    menus.setStoryContext("campaign");
    const commands = (disabled: boolean) => [{ id: "characters", label: "Characters", ownButton: true, disabled }, { id: "about", label: "About" }];
    menus.setCampaignCommands(commands(true), earlier);
    const button = own()!;
    expect([button.textContent, button.disabled]).toEqual(["Characters", true]);
    expect([...root.querySelectorAll("wa-dropdown-item")].map((item) => item.getAttribute("value"))).toContain("about");
    expect(root.querySelector('wa-dropdown-item[value="characters"]')).toBeNull();

    menus.setCampaignCommands(commands(false), chosen);
    expect(own()).toBe(button);
    expect(button.disabled).toBe(false);
    button.click();
    root.querySelector("[data-shell-campaign-menu] wa-dropdown")!.dispatchEvent(event("wa-select", { item: { value: "about" } }));
    expect(chosen.mock.calls).toEqual([["characters"], ["about"]]);
    expect(earlier).not.toHaveBeenCalled();
    menus.dispose();
    expect(own()).toBeNull();
  });

  it("hides both outside a campaign", () => {
    const { root, menus } = shell(), host = root.querySelector<HTMLElement>("[data-shell-campaign-menu]")!;
    menus.setCampaignCommands([{ id: "characters", label: "Characters", ownButton: true }], vi.fn());
    expect(host.hidden).toBe(true);
    menus.setStoryContext("campaign");
    expect(host.hidden).toBe(false);
    menus.dispose();
  });
});

it("names the point-of-view list and describes the chosen character in its hint", () => {
  const { document, event } = page(), host = document.createElement("div"), onChoose = vi.fn(), onOpenCharacter = vi.fn();
  document.body.append(host);
  const option = (id: string, name: string, detail: string) => ({ id, name, detail, initials: name[0]!, photoAssetId: null });
  const alden = option("a", "Alden Vey", "Current"), mara = option("m", "Mara", "Last seen: Harbor (turn 4)");
  const handle = mountPointOfViewSelector(host, { onChoose, onOpenCharacter });
  handle.update({ visible: true, enabled: true, options: [alden, mara], selected: mara, notice: { kind: "thin", text: "Only a name so far.", characterLinkId: "m" } } as never);
  const select = host.querySelector<HTMLElement & { value: string; disabled: boolean }>("wa-select")!;
  expect([select.getAttribute("label"), select.value, select.getAttribute("hint")]).toEqual(["Point of view", "m", "Last seen: Harbor (turn 4)"]);
  expect([...select.querySelectorAll("wa-option")].map((item) => item.textContent)).toEqual(["Alden Vey — Current", "Mara — Last seen: Harbor (turn 4)"]);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Only a name so far.");
  const fleshOut = host.querySelector<HTMLElement>("wa-button")!;
  fleshOut.click();
  expect(fleshOut.textContent).toBe("Flesh out");
  expect(onOpenCharacter).toHaveBeenCalledWith("m", fleshOut, true);
  select.value = "a"; select.dispatchEvent(event("change"));
  expect(onChoose).toHaveBeenCalledExactlyOnceWith("a");
});
