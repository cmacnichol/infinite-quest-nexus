import { parseHTML } from "linkedom";
import { expect, vi } from "vitest";
import { mountCampaignEditorPage } from "../../apps/web-next/src/campaign-editor-page.js";
import type { CampaignSection } from "../../apps/web-next/src/campaign-editor-model.js";
import { installDialogs } from "../helpers/dialogs.js";

export type Control = HTMLElement & { value: string | null; checked: boolean; disabled: boolean };
export type Answer = unknown | ((body: unknown, url: URL) => unknown);

export const campaign = {
  id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 1,
  worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
  latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
  textProviderProfileId: null, imageProviderProfileId: null, auxiliaryModelChoice: "default", turnControlStyle: "action_only",
  storyLengthProfile: "standard", storyContextBudgetTokens: 64000, characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false
};
export const failure = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** The real campaign page in front of a server that answers by "METHOD /path". Paths without `/api/v1` belong to the campaign. */
export async function openSection(section: CampaignSection, answers: Record<string, Answer> = {}, options: { campaign?: object; search?: string } = {}) {
  const { document, window } = parseHTML("<html><body><div id=app></div></body></html>"), stored = { ...campaign, ...options.campaign };
  installDialogs(document as unknown as Document);
  Object.defineProperty(window, "location", { configurable: true, value: { href: "http://localhost/", origin: "http://localhost", search: options.search ?? "", hash: "", reload: vi.fn(), assign: vi.fn() } });
  const requests: { method: string; path: string; body: unknown }[] = [];
  const all: Record<string, Answer> = {
    "GET /api/v1/campaigns": { campaigns: [stored] }, "GET /api/v1/providers": { providers: [] }, "GET /state": { revision: 4 }, "GET /cost-summary": { hasReportedCosts: false, totals: [] },
    "GET /story-memory": { level: "standard", reviewMode: "off", availableLevels: ["off", "standard", "enhanced"] }, ...answers
  };
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "http://localhost"), method = init.method ?? "GET", own = `/api/v1/campaigns/${stored.id}`;
    const path = url.pathname.startsWith(own) ? url.pathname.slice(own.length) : url.pathname, body = init.body ? JSON.parse(String(init.body)) as unknown : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    const answer = all[`${method} ${path}`], value = typeof answer === "function" ? await (answer as (body: unknown, url: URL) => unknown)(body, url) : answer;
    if (value instanceof Response) return value;
    return value === undefined ? failure(404, { message: `No answer for ${method} ${path}` }) : new Response(JSON.stringify(value), { status: 200 });
  }));
  const root = document.querySelector<HTMLElement>("#app")!, mounted = mountCampaignEditorPage(root, { campaignId: stored.id, section });
  const find = (selector: string) => root.querySelector<Control>(selector);
  const send = (element: Element, name: string) => element.dispatchEvent(new window.Event(name, { bubbles: true, cancelable: true }));
  const button = (label: string, from: ParentNode = document) => [...from.querySelectorAll<Control>("wa-button")].find((item) => item.textContent === label && !item.classList.contains("app-dialog__close"))!;
  await vi.waitFor(() => expect(find("#campaign-section")!.getAttribute("aria-busy")).toBe("false"));
  return {
    document: document as unknown as Document, root, mounted, requests, find, send, button,
    field: (label: string) => find(`[label="${label}"]`)!,
    set(control: Control, value: string) { control.value = value; send(control, "input"); send(control, "change"); },
    submit: (control: Element) => send(control.closest("form")!, "submit"),
    loaded: (selector: string) => vi.waitFor(() => { const found = find(selector); expect(found, root.textContent ?? "").toBeTruthy(); return found!; }),
    says: (text: string) => vi.waitFor(() => expect(root.textContent).toContain(text)),
    options: (control: Element) => [...control.querySelectorAll("wa-option")].map((option) => [option.getAttribute("value"), option.textContent, option.hasAttribute("disabled")])
  };
}
