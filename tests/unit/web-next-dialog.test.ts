import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { confirmAction } from "../../apps/web-next/src/ui/confirm-dialog.js";
import { mountDialog } from "../../apps/web-next/src/ui/dialog.js";
import { installDialogs, pressEscape } from "../helpers/dialogs.js";

function fixture() {
  const { document, Event } = parseHTML("<html><body></body></html>").window;
  return { document, Event };
}

function installNativeDialogStubs(dialog: HTMLDialogElement, Event: typeof globalThis.Event) {
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  const close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  });
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value: showModal },
    close: { configurable: true, value: close }
  });
  return { showModal, close };
}

describe("mountDialog", () => {
  it("mounts a labelled native dialog with caller-owned body and footer slots", () => {
    const { document } = fixture();
    const dialog = mountDialog(document, { label: "Campaign Settings" });

    document.body.append(dialog.element);
    dialog.body.append(document.createElement("p"));
    dialog.footer.append(document.createElement("button"));

    const labelledBy = dialog.element.getAttribute("aria-labelledby");
    expect(dialog.element.localName).toBe("dialog");
    expect(labelledBy).toMatch(/^infinite-quest-dialog-title-\d+$/);
    expect(document.getElementById(labelledBy ?? "")?.textContent).toBe("Campaign Settings");
    expect(dialog.body.classList.contains("app-dialog__body")).toBe(true);
    expect(dialog.footer.classList.contains("app-dialog__footer")).toBe(true);
    expect(dialog.element.getAttribute("aria-modal")).toBe("true");
    expect(dialog.element.querySelector("wa-button")?.textContent).toBe("Close");
  });

  it("uses native modal methods and restores a connected opener after a native close event", () => {
    const { document, Event } = fixture();
    const opener = document.createElement("button");
    const focus = vi.fn();
    Object.defineProperty(opener, "focus", { configurable: true, value: focus });
    document.body.append(opener);
    const onClose = vi.fn();
    const dialog = mountDialog(document, { label: "Campaign Settings", onClose });
    document.body.append(dialog.element);
    const native = installNativeDialogStubs(dialog.element, Event);

    dialog.open(opener);
    dialog.open();
    expect(native.showModal).toHaveBeenCalledTimes(1);
    expect(dialog.element.hasAttribute("open")).toBe(true);

    dialog.close();
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(dialog.element.hasAttribute("open")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("restores the opener before onClose can direct focus to a follow-up surface", () => {
    const { document, Event } = fixture();
    const opener = document.createElement("button");
    const followUp = document.createElement("button");
    const focusOrder: string[] = [];
    Object.defineProperty(opener, "focus", { configurable: true, value: () => focusOrder.push("opener") });
    Object.defineProperty(followUp, "focus", { configurable: true, value: () => focusOrder.push("follow-up") });
    document.body.append(opener, followUp);
    const dialog = mountDialog(document, {
      label: "Campaign Settings",
      onClose: () => followUp.focus()
    });
    document.body.append(dialog.element);
    installNativeDialogStubs(dialog.element, Event);

    dialog.open(opener);
    dialog.close();

    expect(focusOrder).toEqual(["opener", "follow-up"]);
  });

  it("closes through its explicit control and safely ignores repeated closure and disposal", () => {
    const { document, Event } = fixture();
    const dialog = mountDialog(document, { label: "Campaign Settings" });
    document.body.append(dialog.element);
    const native = installNativeDialogStubs(dialog.element, Event);

    dialog.open();
    const closeButton = dialog.element.querySelector<HTMLElement>("wa-button");
    closeButton?.dispatchEvent(new Event("click"));
    dialog.close();
    dialog.dispose();
    dialog.dispose();
    dialog.open();

    expect(native.close).toHaveBeenCalledTimes(1);
    expect(native.showModal).toHaveBeenCalledTimes(1);
    expect(dialog.element.isConnected).toBe(false);
  });
});

describe("confirmAction", () => {
  type Control = HTMLElement & { value: string; disabled: boolean };
  function ask(typed?: string) {
    const { document, Event } = fixture();
    installDialogs(document as unknown as Document);
    const answer = confirmAction(document as unknown as Document, { title: "Delete world?", message: "It is gone.", details: ["<b>Two</b> versions"], confirm: "Delete", kind: "danger", ...(typed === undefined ? {} : { typed }) });
    const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
    return { Event, answer, dialog, confirm: dialog.querySelector<Control>("[data-confirm-action]")!, field: dialog.querySelector<Control>("[data-confirm-text]") };
  }

  it("answers yes only for the named button", async () => {
    const yes = ask();
    expect([yes.dialog.querySelector("li")!.textContent, yes.confirm.textContent, yes.confirm.getAttribute("variant")]).toEqual(["<b>Two</b> versions", "Delete", "danger"]);
    yes.confirm.click();
    expect(await yes.answer).toBe(true);
    expect(yes.dialog.isConnected).toBe(false);
    const no = ask();
    pressEscape(no.dialog);
    expect(await no.answer).toBe(false);
  });

  it("waits until the asked text was typed", async () => {
    const { Event, answer, confirm, field } = ask("Harbor ");
    const enter = () => field!.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" }));
    enter();
    expect(confirm.disabled).toBe(true);
    field!.value = "harbor"; field!.dispatchEvent(new Event("input"));
    expect(confirm.disabled).toBe(true);
    field!.value = " Harbor"; field!.dispatchEvent(new Event("input"));
    enter();
    expect(await answer).toBe(true);
  });
});
