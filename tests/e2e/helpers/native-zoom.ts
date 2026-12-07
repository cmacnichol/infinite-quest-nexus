import { chromium, expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evidenceEnabled } from "./evidence.js";

/** A persistent Chromium context with an owned extension that can set real browser zoom on a tab. */
export async function zoomContext(info: TestInfo, prefix = "native-zoom-"): Promise<BrowserContext> {
  await mkdir(info.outputDir, { recursive: true });
  const owned = await mkdtemp(resolve(info.outputDir, prefix));
  const extension = resolve(owned, "extension"); await mkdir(extension);
  await writeFile(resolve(extension, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Owned zoom probe", version: "1.0.0", permissions: ["tabs"], background: { service_worker: "worker.js" } }));
  await writeFile(resolve(extension, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});\n");
  const options = { channel: "chromium", headless: true, viewport: null, args: ["--window-size=1280,900", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`] };
  Reflect.set(options, "deviceScaleFactor", undefined);
  return chromium.launchPersistentContext(resolve(owned, "profile"), options);
}

/**
 * Sets native browser zoom to 200% on the page's tab and proves it is native zoom, not CSS zoom:
 * the viewport halves, devicePixelRatio doubles, the root has no CSS zoom, there is no pinch scale,
 * and the page does not overflow horizontally.
 */
export async function setZoom(context: BrowserContext, page: Page, origin: string) {
  const baseline = await page.evaluate(() => ({ innerWidth, outerWidth, devicePixelRatio }));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const tabId = await worker.evaluate(async expected => { const chrome = (globalThis as any).chrome; const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); const matches = tabs.filter((tab: any) => tab.url && new URL(tab.url).origin === expected); if (matches.length !== 1) throw new Error("Owned tab not found"); await chrome.tabs.setZoomSettings(matches[0].id, { mode: "automatic", scope: "per-tab" }); await chrome.tabs.setZoom(matches[0].id, 2); return matches[0].id; }, origin);
  await expect.poll(() => worker.evaluate(id => (globalThis as any).chrome.tabs.getZoom(id), tabId)).toBe(2);
  const metrics = await page.evaluate(() => ({ innerWidth, outerWidth, devicePixelRatio, scrollWidth: document.documentElement.scrollWidth, rootZoom: getComputedStyle(document.documentElement).zoom, scale: visualViewport?.scale }));
  expect(metrics.innerWidth / baseline.innerWidth).toBeCloseTo(0.5, 1);
  expect(metrics.devicePixelRatio / baseline.devicePixelRatio).toBeCloseTo(2, 1);
  expect(metrics.rootZoom).toBe("1");
  expect(metrics.scale).toBe(1);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
  return { tabZoom: 2, baseline, metrics };
}

/** Captures the visible viewport through CDP (Playwright's screenshot does not honour native zoom). */
export async function captureViewport(context: BrowserContext, page: Page, root: string, name: string) {
  await mkdir(root, { recursive: true });
  if (!evidenceEnabled) return;
  const cdp = await context.newCDPSession(page);
  try { const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }); await writeFile(resolve(root, `${name}.png`), Buffer.from(shot.data, "base64")); }
  finally { await cdp.detach(); }
}
