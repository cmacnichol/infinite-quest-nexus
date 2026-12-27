import { parseHTML } from "linkedom";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  loader: (() => Promise.resolve()) as () => Promise<void>,
  mount: vi.fn((_page: string) => ({ dispose: vi.fn() }))
}));

vi.mock("../../apps/web-next/src/ui/web-awesome", () => ({ ensureWebAwesome: () => mocked.loader() }));
vi.mock("../../apps/web-next/src/home/home-page", () => ({ mountHomePage: () => mocked.mount("home") }));
vi.mock("../../apps/web-next/src/world-library-page", () => ({ mountWorldLibraryPage: () => mocked.mount("worlds") }));
vi.mock("../../apps/web-next/src/story-player-page", () => ({ mountStoryPlayerPage: () => mocked.mount("story") }));
vi.mock("../../apps/web-next/src/campaign-editor-page", () => ({ mountCampaignEditorPage: (_root: unknown, { section }: { section: string }) => mocked.mount(`campaign ${section}`) }));
vi.mock("../../apps/web-next/src/data-transfer-page", () => ({ mountDataTransferPage: () => mocked.mount("transfer") }));
vi.mock("../../apps/web-next/src/settings/page", () => ({ mountSettingsPage: (_root: unknown, { section }: { section: string }) => mocked.mount(`settings ${section}`) }));

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function boot(loader: () => Promise<void>, address = "/app/") {
  const { document } = parseHTML('<html><body><div id="app"></div></body></html>');
  const window = new EventTarget() as EventTarget & Pick<Window, "location" | "document">;
  const location = Object.assign(new URL(address, "http://localhost"), { replace: vi.fn() });
  Object.assign(window, { location, document });
  mocked.loader = loader;
  mocked.mount.mockClear();
  const previous = new Map<PropertyKey, PropertyDescriptor | undefined>();
  for (const [name, value] of [["window", window], ["document", window.document]] as const) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  vi.resetModules();
  await import("../../apps/web-next/src/bootstrap.js");
  return { window, replace: location.replace, mount: mocked.mount, restore: () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  } };
}

// The first start reads the whole application from disk. That takes seconds on a busy computer and is not what the tests measure.
beforeAll(async () => { (await boot(() => new Promise(() => undefined))).restore(); }, 30_000);
afterEach(() => { vi.resetModules(); });

it("does not mount after non-persisted pagehide while Core loading is pending", async () => {
  let resolve: (() => void) | undefined;
  const fixture = await boot(() => new Promise<void>((done) => { resolve = done; }));
  const hide = new Event("pagehide");
  Object.defineProperty(hide, "persisted", { value: false });
  fixture.window.dispatchEvent(hide);
  resolve?.();
  await settle();
  expect(fixture.mount).not.toHaveBeenCalled();
  fixture.restore();
});

it("retries a failed Core load without adding another pagehide listener", async () => {
  const loader = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce();
  const fixture = await boot(loader);
  await settle();
  fixture.window.document.querySelector<HTMLButtonElement>("button")?.click();
  await settle();
  expect(fixture.mount).toHaveBeenCalledExactlyOnceWith("home");
  const hide = new Event("pagehide");
  Object.defineProperty(hide, "persisted", { value: false });
  fixture.window.dispatchEvent(hide);
  fixture.restore();
});

const campaignId = "11111111-1111-4111-8111-111111111111";

it.each([
  ["/app", "home"], ["/app/worlds", "worlds"], ["/app/story", "story"], [`/app/story/${campaignId}?turn=3`, "story"], [`/app/campaigns/${campaignId}/illustrations`, "campaign illustrations"],
  ["/app/settings", "settings providers"], ["/app/settings?section=prompts", "settings prompts"], ["/app/data-transfer", "transfer"]
])("opens %s", async (address, page) => {
  const fixture = await boot(() => Promise.resolve(), address);
  await vi.waitFor(() => expect(fixture.mount).toHaveBeenCalledExactlyOnceWith(page));
  expect(fixture.replace).not.toHaveBeenCalled();
  fixture.restore();
});

it("leads the old address of a campaign's settings to its page, and shows nothing in between", async () => {
  const fixture = await boot(() => Promise.resolve(), `/app/settings?section=campaign&campaignId=${campaignId}#illustrations`);
  await settle();
  expect(fixture.replace).toHaveBeenCalledExactlyOnceWith(`/app/campaigns/${campaignId}/illustrations`);
  expect(fixture.mount).not.toHaveBeenCalled();
  fixture.restore();
});

it.each([
  ["#world-library", "/app/worlds"],
  [`#world-library?worldId=${ID}`, `/app/worlds/${ID}`],
  ["#campaigns", "/app/campaigns"],
  [`#campaigns?campaignId=${ID.toUpperCase()}`, `/app/campaigns/${ID}/overview`],
  ["#campaigns?campaignId=//elsewhere.example", "/app/campaigns"],
  ["#providers", "/app/settings?section=providers"],
  ["#prompt-library", "/app/settings?section=prompts"],
  [`#prompt-library?campaignId=${ID}`, `/app/campaigns/${ID}/prompts`],
  ["#data-transfer", "/app/data-transfer"],
  ["#imports", "/app/data-transfer"]
])("forwards the old library address %s to %s", async (hash, target) => {
  const fixture = await boot(() => Promise.resolve(), `/app/${hash}`);
  await settle();
  expect(fixture.replace).toHaveBeenCalledExactlyOnceWith(target);
  expect(fixture.mount).not.toHaveBeenCalled();
  fixture.restore();
});

it.each(["", "#dashboard", "#main-content", "#unknown?worldId=1"])("opens Home for the address part \"%s\"", async (hash) => {
  const fixture = await boot(() => Promise.resolve(), `/app/${hash}`);
  await settle();
  expect(fixture.replace).not.toHaveBeenCalled();
  expect(fixture.mount).toHaveBeenCalledExactlyOnceWith("home");
  fixture.restore();
});
