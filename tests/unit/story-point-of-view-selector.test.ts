import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { mountPointOfViewSelector } from "../../apps/web/src/point-of-view-selector.js";
import type { PointOfViewSelectorView } from "../../packages/client-core/src/index.js";

const alden = { id: "a", name: "Alden Vey", initials: "AV", detail: "Current", current: true, photoAssetId: null };
const mara = { id: "m", name: "Mara", initials: "M", detail: "Last seen: Harbor (turn 4)", current: false, photoAssetId: null };
const viewOf = (extra: Partial<PointOfViewSelectorView> = {}): PointOfViewSelectorView =>
  ({ visible: true, enabled: true, selected: alden, options: [alden, mara], notice: null, choicesVisible: true, placeholder: "What does Alden Vey do?", ...extra });

function mount() {
  const { document, Event } = parseHTML("<html><body><div id='host'></div></body></html>");
  const host = document.querySelector<HTMLElement>("#host")!, onChoose = vi.fn(), onOpenCharacter = vi.fn();
  const handle = mountPointOfViewSelector(host, { onChoose, onOpenCharacter });
  return { host, handle, onChoose, onOpenCharacter, Event, select: host.querySelector("select")!, link: host.querySelector("button")!, status: host.querySelector("[role=status]")! };
}

describe("point-of-view control", () => {
  it("is hidden until it has something to show", () => {
    const { host, handle } = mount();
    expect(host.hidden).toBe(true);
    handle.update(viewOf()); expect(host.hidden).toBe(false);
    handle.update(viewOf({ visible: false })); expect(host.hidden).toBe(true);
    handle.update(viewOf()); handle.update(null); expect(host.hidden).toBe(true);
  });

  it("labels the list, names each option and describes the selected one", () => {
    const { host, handle, select } = mount();
    handle.update(viewOf({ selected: mara }));
    expect(host.querySelector("label")!.getAttribute("for")).toBe(select.id);
    expect(host.querySelector("label")!.textContent).toBe("Point of view");
    expect([...select.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Alden Vey — Current", "Mara — Last seen: Harbor (turn 4)"]);
    const described = select.getAttribute("aria-describedby")!;
    expect(host.querySelector(`#${described}`)!.textContent).toBe("Last seen: Harbor (turn 4)");
    expect(host.querySelector(".point-of-view-initials")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows a notice in the live region and links a thin character", () => {
    const { handle, status, link, select, onOpenCharacter, Event } = mount();
    handle.update(viewOf({ selected: mara, notice: { kind: "thin", text: "Only a name so far.", characterLinkId: "m" } }));
    expect(status.textContent).toBe("Only a name so far.");
    expect(select.getAttribute("aria-describedby")).toContain(status.id);
    expect(link.hidden).toBe(false);
    link.dispatchEvent(new Event("click"));
    expect(link.textContent).toBe("Flesh out"); expect(onOpenCharacter).toHaveBeenCalledWith("m", link, true);
    handle.update(viewOf({ notice: { kind: "unavailable", text: "Turn on Story Memory." } }));
    expect(link.hidden).toBe(true);
  });

  it("can be disabled, and keeps its elements when nothing changed", () => {
    const { handle, select } = mount();
    handle.update(viewOf());
    const option = select.querySelector("option");
    handle.update(viewOf({ enabled: false }));
    expect(select.disabled).toBe(true);
    expect(select.querySelector("option")).toBe(option);
  });

  it("shows markup in a name as text", () => {
    const { host, handle, select } = mount();
    const evil = { ...mara, name: "<img src=x onerror=alert(1)>" };
    handle.update(viewOf({ options: [alden, evil], selected: evil }));
    expect(host.querySelector("img")).toBeNull();
    expect(select.querySelectorAll("option")[1]!.textContent).toContain("<img src=x");
  });
});
