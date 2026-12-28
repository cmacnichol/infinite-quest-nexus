import { expect, test, type Page } from "@playwright/test";
import { chooseOption, tick } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";
import { type SafeProviderProfileView, LEGACY_RESPONSE_FORMAT_IDENTITIES, CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY } from "../../packages/contracts/src/provider-profile-view.js";
import { openAiOutputSchemaVersions } from "../../packages/contracts/src/provider-output-schema.js";

const screenshots = "test-results/review-assets/settings-panel";

type Provider = Record<string, unknown> & {
  id: string;
  name: string;
  providerType: string;
  providerRole: string;
  baseUrl: string;
  defaultModel: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  configuration: Record<string, unknown>;
  enabled: boolean;
  isDefault: boolean;
  responseFormatCapability?: Record<string, unknown>;
};

function requiredAt<T>(values: readonly T[], index: number, label: string): T {
  const value = values[index];
  if (value === undefined) throw new Error(`Expected ${label} at index ${index}.`);
  return value;
}

function relevantRuntimeErrors(errors: readonly string[]) {
  return errors.filter((error) => error !== "Failed to load resource: the server responded with a status of 404 (Not Found)");
}

type Capability = NonNullable<SafeProviderProfileView["responseFormatCapability"]>;

const capability = (status: "verified" | "advertised" | "unsupported" | "unknown", expiresInMs = 60_000): Capability => ({
  version: 1,
  model: "safe-model",
  expectedRegistryDigest: "bounded-digest",
  advertisedAt: new Date(Date.now() - 1_000).toISOString(),
  operations: [{ operation: "story", streaming: false, status: status === "advertised" ? "unknown" : status,
    reason: status === "unsupported" ? "schema_incompatible" : "available", ...CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY,
    verifiedAt: status === "verified" ? new Date(Date.now() - 1_000).toISOString() : null,
    expiresAt: status === "verified" ? new Date(Date.now() + expiresInMs).toISOString() : null }]
});

async function installProviderApi(page: Page) {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });
  const providers: Provider[] = [{
    healthStatus: "healthy", consecutiveFailures: 0, lastHealthCheckAt: null, lastHealthError: null, hasApiKey: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    id: "11111111-1111-4111-8111-111111111111", name: "Text A", providerType: "openrouter", providerRole: "text", baseUrl: "https://provider.invalid", defaultModel: "safe-model", contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0.8, requestTimeoutMs: 300000, configuration: {}, enabled: true, isDefault: true
  }];
  const writes: Record<string, unknown>[] = [];
  let modelCapability = capability("verified");
  let heldModelRoute: import("@playwright/test").Route | null = null;
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/providers" && request.method() === "GET") return route.fulfill({ contentType: "application/json", body: JSON.stringify({ providers }) });
    if (url.pathname === "/api/v1/providers/11111111-1111-4111-8111-111111111111/models" && request.method() === "GET") {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ models: [{ id: "safe-model", displayName: "Safe model", loaded: true, instanceId: "safe-model", contextLength: 32768, responseFormatCapability: modelCapability }] }) });
    }
    if (url.pathname === "/api/v1/providers/discover-models" && request.method() === "POST") {
      return route.fulfill({json:{models:[{id:"changed-endpoint-model",displayName:"Changed endpoint model",loaded:true}]}});
    }
    if (url.pathname.startsWith("/api/v1/providers/") && request.method() === "PATCH") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push(body);
      const provider = providers.find((item) => item.id === url.pathname.split("/").at(-1));
      if (provider) Object.assign(provider, body, { configuration: body.configuration });
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(provider) });
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({}) });
  });
  return {
    providers, writes, runtimeErrors,
    setModelCapability: (value: ReturnType<typeof capability>) => { modelCapability = value; },
    holdNextModelDiscovery: async () => page.route("**/api/v1/providers/11111111-1111-4111-8111-111111111111/models", async (route) => { heldModelRoute = route; await page.unroute("**/api/v1/providers/11111111-1111-4111-8111-111111111111/models"); }),
    resolveHeldModelDiscovery: async () => { const route = heldModelRoute; heldModelRoute = null; if (route) await route.fulfill({ contentType: "application/json", body: JSON.stringify({ models: [{ id: "safe-model", displayName: "Safe model", loaded: true, instanceId: "safe-model", contextLength: 32768, responseFormatCapability: modelCapability }] }) }); }
  };
}

async function openTextAProviderEditor(page: Page) {
  await expect(page.locator('.settings-owner-editor')).toBeVisible();
  const row = page.locator("#providerProfileList .provider-profile").filter({ hasText: "Text A" });
  await expect(row).toBeVisible();
  await expect(row.getByText("Text A", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.locator("#providerDialog")).toBeVisible();
  const advanced = page.locator("#providerAdvancedSettings");
  await advanced.locator(":scope > summary").click();
  await expect(advanced).toHaveAttribute("open", "");
}

test("Manifest gateway inventory shows a validated code and drops private rejection text", async ({ page }) => {
  const api = await installProviderApi(page);
  Object.assign(requiredAt(api.providers, 0, "provider"), { providerType: "manifest" });
  let manifestCode = "M005";
  await page.route("**/api/v1/providers/*/models?*", route => route.fulfill({ status: 502, json: {
    code: "provider_request_rejected", message: "PRIVATE_PROMPT",
    details: { httpStatus: 401, rejection: { reason: "authentication", manifestCode } }
  } }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await page.locator("#providerDefaultModel").click();
  const status = page.locator("#providerModelPickerStatus");
  await page.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("HTTP 401");
  await expect(status).toContainText("M005");
  await expect(page.locator("body")).not.toContainText("PRIVATE");
  await captureEvidence(page, { path: "test-results/manifest-errors/inventory.png", animations: "disabled" });
  manifestCode = "mnfst_PRIVATE";
  await page.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("Check the endpoint and credentials");
  await expect(page.locator("body")).not.toContainText("PRIVATE");
});

function currentCoverage(model = "safe-model"): Capability {
  const game = ["rpg_assessment", "event_trigger_before", "event_trigger_after", "scene_coverage", "event_coverage"] as const;
  const all = ["story", "choices", "continuity_review", ...game] as const;
  return {
    ...capability("verified"), model,
    requirements: { game: ["story:nonstream", ...game.map(name => `${name}:nonstream` as const)], storyteller: ["story:nonstream", "choices:nonstream"] },
    operations: all.map(operation => {
      const schema = requiredAt(openAiOutputSchemaVersions(operation), 0, "OpenAI schema");
      return { ...requiredAt(capability("verified").operations, 0, "operation"), operation,
        schemaVersion: schema.version, schemaHash: schema.schemaHash };
    })
  };
}

for (const mode of ["new", "saved"]) test(`Chronicle picker refresh preserves custom IDs for ${mode} providers`, async ({ page }) => {
  const api = await installProviderApi(page);
  if (mode === "saved") Object.assign(requiredAt(api.providers, 0, "provider"), {
    providerType: "openai_compatible", providerRole: "embedding", defaultModel: "private-encoder"
  });
  let empty = false;
  let failed = false;
  await page.route(mode === "saved" ? "**/api/v1/providers/*/models?*" : "**/api/v1/providers/discover-models",
    route => failed ? route.fulfill({ status: 502, json: {} }) : route.fulfill({ json: {
      models: empty ? [] : [{ id: "encoder", displayName: "Embedding model" }]
    } }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  const field = page.locator("#providerDefaultModel input");
  if (mode === "saved") {
    await openTextAProviderEditor(page);
  } else {
    await page.locator("#newProviderButton").click();
    await chooseOption(page.locator("#providerType"), "openai_compatible");
    await chooseOption(page.locator("#providerRole"), "embedding");
    await page.locator("#providerBaseUrl input").fill("https://provider.invalid");
    await field.click();
    await page.locator("#providerCustomModel input").fill("private-encoder");
    await page.locator("#applyCustomProviderModel").click();
  }
  await field.click();
  const dialog = page.locator("#providerModelDialog");
  await expect(dialog.locator(".provider-model-choice")).toHaveText(/Embedding model/);
  await captureEvidence(dialog, { path: `${screenshots}/embedding-${mode}.png` });
  empty = true;
  await dialog.locator("#refreshProviderModelDialog").click();
  const status = dialog.locator("#providerModelPickerStatus");
  await expect(status).toContainText("No compatible embedding models");
  await expect(status).toContainText("The selected ID is unlisted. Your selection is unchanged.");
  await expect(dialog.locator(".provider-model-choice")).toHaveCount(0);
  await expect(dialog.locator("#providerCustomModel input")).toBeEnabled();
  await expect(field).toHaveValue("private-encoder");
  await captureEvidence(dialog, { path: `${screenshots}/embedding-empty-${mode}.png` });
  failed = true;
  await dialog.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("inventory is unavailable");
  await expect(field).toHaveValue("private-encoder");
});

for (const [mode, providerType, width] of [["new", "lmstudio", 1280], ["saved", "lmstudio", 390], ["new", "openai_compatible", 390], ["saved", "openai_compatible", 1280]] as const) {
  test(`a ${mode} ${providerType} profile says why it gets no models at ${width}px, and lists them once the cause is gone`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const api = await installProviderApi(page);
    const profile = Object.assign(requiredAt(api.providers, 0, "provider"), { providerType, baseUrl: "http://192.0.2.10:1234/v1" });
    let failure: Record<string, unknown> | null = null;
    await page.route(mode === "saved" ? "**/api/v1/providers/*/models?*" : "**/api/v1/providers/discover-models", route => failure
      ? route.fulfill({ status: 502, json: { message: "Private message", ...failure } })
      : route.fulfill({ json: { models: [{ id: "safe-model", displayName: "Storyteller" }] } }));
    await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
    if (mode === "saved") await openTextAProviderEditor(page);
    else {
      await page.locator("#newProviderButton").click();
      await chooseOption(page.locator("#providerType"), providerType);
      await page.locator("#providerBaseUrl input").fill(profile.baseUrl);
    }
    failure = { code: "provider_address_not_allowed" };
    await page.locator("#refreshProviderModels").click();
    const dialog = page.locator("#providerModelDialog");
    const status = dialog.locator("#providerModelPickerStatus");
    const refresh = dialog.locator("#refreshProviderModelDialog");
    const inventory = page.locator('[data-provider-readiness="text"] [data-readiness-inventory]');
    await expect(status).toHaveText("Model inventory is unavailable. This installation may not connect to 192.0.2.10. Enter a host name of the same server that is already allowed, or add 192.0.2.10 to PROVIDER_NETWORK_ALLOWLIST and restart Nexus.");
    await expect(status).toHaveClass(/error/);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await captureEvidence(page, { path: `${screenshots}/model-list-not-allowed-${mode}-${providerType}-${width}.png`, animations: "disabled" });
    for (const [next, advice] of [
      [{ code: "provider_host_not_found" }, "The server does not know the host name 192.0.2.10. Check it, or use the IP address."],
      [{ code: "provider_unreachable" }, "The server could not connect to 192.0.2.10:1234. Check the address and the port"],
      [{ code: "provider_no_answer" }, "192.0.2.10 did not answer in time. Check the address and that the provider is running, or raise the request timeout."],
      [{ code: "provider_redirected" }, "192.0.2.10 sends the request on to another address"],
      [{ code: "provider_request_rejected", details: { httpStatus: 401, rejection: { reason: "authentication" } } }, "HTTP 401. Check the provider credentials and permissions."],
      [{ code: "model_list_forbidden" }, "(HTTP 403). Check what the API key may do, or enter the ID under Custom model ID."],
      [{ code: "model_list_not_found" }, "(HTTP 404). Check the base URL and the provider type, or enter the ID under Custom model ID."],
      [{ code: "invalid_model_list" }, "The provider returned an invalid model list. Check the base URL and the provider type, or enter the ID under Custom model ID."],
      [{ code: "unrecognized_error" }, "Check the endpoint and credentials, then refresh."],
      [{}, "Check the endpoint and credentials, then refresh."]
    ] as const) {
      failure = next;
      await refresh.click();
      await expect(status).toContainText(advice);
      await expect(status).not.toContainText("Private message");
      if (mode === "saved") await expect(inventory).toContainText("unavailable");
    }
    // The reason takes the whole width of the card.
    failure = { code: "invalid_model_list" };
    await refresh.click();
    await expect(status).toContainText("invalid model list");
    if (mode === "saved") expect(await inventory.evaluate(node => node.clientWidth === node.parentElement!.clientWidth)).toBe(true);
    failure = null;
    await refresh.click();
    await expect(status).toContainText("1 model entry found.");
    await expect(status).not.toHaveClass(/error/);
    await expect(dialog.locator(".provider-model-choice")).toHaveText(/Storyteller/);
    await captureEvidence(page, { path: `${screenshots}/model-list-retry-${mode}-${providerType}-${width}.png`, animations: "disabled" });
    if (mode === "saved") await expect(inventory).toHaveText("available");
    expect(relevantRuntimeErrors(api.runtimeErrors).filter(message => !message.includes("status of 502"))).toEqual([]);
    expect(api.writes).toHaveLength(0);
  });
}

test("readiness and editor both exclude a saved model without text output", async ({ page }) => {
  const api = await installProviderApi(page);
  const profile = requiredAt(api.providers, 0, "provider");
  profile.providerType = "openai_compatible";
  await page.route("**/api/v1/providers/*/models?*", route => route.fulfill({ json: {
    models: [{ id: profile.defaultModel, displayName: "Audio only", textOutputUnsupported: true }]
  } }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  const card = page.locator('[data-provider-readiness="text"]');
  // The button does nothing until the profiles are there.
  await expect(page.locator("#providerProfileList").getByText("Text A", { exact: true })).toBeVisible();
  await card.locator("[data-readiness-check]").click();
  const inventory = card.locator("[data-readiness-inventory]");
  await expect(inventory).toHaveText("unlisted");
  await openTextAProviderEditor(page);
  const field = page.locator("#providerDefaultModel input");
  await field.click();
  const dialog = page.locator("#providerModelDialog");
  await dialog.locator("#refreshProviderModelDialog").click();
  await expect(dialog.locator("#providerModelPickerStatus")).toContainText("The selected ID is unlisted. Your selection is unchanged.");
  await expect(dialog.locator(".provider-model-choice")).toHaveCount(0);
  await expect(field).toHaveValue(profile.defaultModel);
  await expect(inventory).toHaveText("unlisted");
  await captureEvidence(dialog, { path: `${screenshots}/text-empty-saved.png` });
});

test("V2 readiness and editor agree after an inventory check and a rejected refresh", async ({ page }) => {
  const api = await installProviderApi(page);
  const evidence = currentCoverage();
  const profile = requiredAt(api.providers, 0, "provider");
  Object.assign(profile, { providerType: "openai", healthStatus: "unknown", lastHealthCheckAt: null, responseFormatCapability: evidence });
  api.setModelCapability(evidence);
  await page.setViewportSize({ width: 1280, height: 1060 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  const card = page.locator('[data-provider-readiness="text"]');
  await expect(page.locator("#providerProfileList").getByText("Text A", { exact: true })).toBeVisible();
  await card.locator("[data-readiness-check]").click();
  await expect(card).toHaveAttribute("data-readiness-state", "ready");
  await openTextAProviderEditor(page);
  const summary = page.locator("#providerResponseFormatCapability");
  await expect(summary).toContainText("Verified schema coverage");
  await summary.locator("summary").click();
  await expect(summary).toContainText(requiredAt(evidence.operations, 0, "story").schemaHash);
  await expect(summary).toContainText(/Continuity review/);
  await summary.scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: "test-results/provider-readiness-picker/schema-coverage.png", animations: "disabled" });
  api.setModelCapability({ ...evidence, operations: evidence.operations.map(row => row.operation === "rpg_assessment"
    ? { ...row, status: "unknown", reason: "expired", verifiedAt: null, expiresAt: null } : row) });
  await page.locator("#refreshProviderModels").click();
  await expect(summary).toContainText("Game: expired");
  await expect(summary).toContainText("Storyteller: verified");
  await expect(summary).toContainText(/RPG assessment.*expired/i);
  await expect(card.locator("[data-readiness-capability]")).toContainText("Partial");
  await expect(card).toContainText(/Game: expired.*RPG assessment/i);
  api.setModelCapability({ ...evidence, operations: evidence.operations.filter(row => row.operation !== "choices") });
  await page.locator("#refreshProviderModelDialog").click();
  await expect(summary).toContainText(/Choices.*missing verification/i);
  await expect(card).toContainText(/Storyteller: unknown.*Choices/i);
  api.setModelCapability({ ...evidence, operations: evidence.operations.map(row => ({
    ...row, status: "unsupported", reason: "not_advertised", verifiedAt: null, expiresAt: null
  })) });
  await page.locator("#refreshProviderModelDialog").click();
  await expect(summary).toContainText(/does not advertise/i);
  await expect(card.locator("[data-readiness-capability]")).toHaveText("Not supported");
  await expect(card).toHaveAttribute("data-readiness-state", "unavailable");
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

for (const width of [1280, 390]) test(`provider model groups keep retirement independent of operation support at ${width}px`, async ({ page }) => {
  const api = await installProviderApi(page);
  const profile = requiredAt(api.providers, 0, "provider");
  Object.assign(profile, { providerType: width === 390 ? "openai_compatible" : "openai" });
  const evidence = currentCoverage();
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const models = [
    { id: "safe-model", displayName: "Storyteller", shutdownDate: tomorrow, responseFormatCapability: {
      ...evidence, operations: evidence.operations.map(row => row.operation === "choices"
        ? { ...row, status: "unsupported", reason: "schema_incompatible", verifiedAt: null, expiresAt: null } : row)
    } },
    { id: "custom-image-2026-10-01", displayName: "Custom gateway model" },
    { id: "archived", displayName: "Archived", shutdownDate: today },
    { id: "audio", displayName: "Audio only", textOutputUnsupported: true }
  ];
  let failureCode = "";
  let rejection: Record<string, string> = {};
  await page.route("**/api/v1/providers/*/models?*", route => failureCode
    ? route.fulfill({ status: 502, json: { code: failureCode, message: "Private message", details: { httpStatus: 429, rejection } } })
    : route.fulfill({ json: { models } }));
  await page.setViewportSize({ width, height: width < 600 ? 900 : 1100 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  const field = page.locator("#providerDefaultModel input");
  await field.click();
  const dialog = page.locator("#providerModelDialog");
  const group = (name: string) => dialog.getByRole("group", { name, exact: true });
  await expect(group("Verified")).toContainText("Retiring " + tomorrow);
  await expect(group("Unverified")).toContainText("Retired " + today);
  const manual = group("Unverified").getByRole("button", { name: /Custom gateway model/ });
  await expect(manual).toBeEnabled();
  await expect(manual).not.toContainText(/retired|retiring/i);
  await expect(dialog.getByRole("button", { name: /Audio only/ })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Use custom ID" })).toBeVisible();
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await captureEvidence(page, { path: `test-results/provider-readiness-picker/operation-groups-${width}.png`, animations: "disabled" });
  await chooseOption(dialog.getByLabel("Check operation"), "choices");
  await expect(group("Incompatible")).toContainText("Retiring " + tomorrow);
  await expect(field).toHaveValue("safe-model");
  models.shift();
  const status = dialog.locator("#providerModelPickerStatus");
  await dialog.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("unlisted");
  const inventory = page.locator('[data-provider-readiness="text"] [data-readiness-inventory]');
  await expect(inventory).toHaveText("unlisted");
  for (const [code, reason] of [
    ["model_list_forbidden", "HTTP 403"],
    ["model_list_not_found", "HTTP 404"],
    ["invalid_model_list", "invalid model list"],
    ["unrecognized_error", "Check the endpoint and credentials"]
  ] as const) {
    failureCode = code;
    await dialog.locator("#refreshProviderModelDialog").click();
    await expect(status).toContainText(reason);
    await expect(status).not.toContainText(/unlisted|Private message/);
    await expect(inventory).toContainText("unavailable");
    await expect(inventory).not.toContainText("Private message");
    if (code !== "unrecognized_error") await expect(inventory).toContainText(reason);
  }
  failureCode = "provider_request_rejected";
  rejection = { reason: "rate", code: "rate_limit_exceeded" };
  await dialog.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("HTTP 429");
  await expect(inventory).toContainText("The provider rate limit was reached.");
  await expect(status).not.toContainText("Private message");
  await captureEvidence(page, { path: `test-results/provider-safe-diagnostics/rejection-${width}.png`, animations: "disabled" });
  rejection = { reason: "rate", code: "Private message" };
  await dialog.locator("#refreshProviderModelDialog").click();
  await expect(status).toContainText("Check the endpoint and credentials");
  await expect(status).not.toContainText("Private message");
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("safe-model");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("32768");
  expect(relevantRuntimeErrors(api.runtimeErrors).filter(message => !message.includes("status of 502"))).toEqual([]);
  expect(api.writes).toHaveLength(0);
});

test("Nexus shows Required for an older profile without a saved choice, and saves only an explicit one", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "required");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(1);
  expect((requiredAt(api.writes, 0, "legacy provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBeUndefined();
  await openTextAProviderEditor(page);
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "auto");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(2);
  expect((requiredAt(api.writes, 1, "automatic provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("auto");
  await page.reload();
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "auto");
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Verified schema coverage");
  await page.locator("#closeProviderModelDialog").click();
  await expect(page.locator("#providerModelDialog")).not.toBeVisible();
  await captureEvidence(page, { path: `${screenshots}/settings-desktop-verified.png`, fullPage: false });
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "required");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await captureEvidence(page, { path: `${screenshots}/settings-desktop-required.png`, fullPage: false });
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(3);
  expect((requiredAt(api.writes, 2, "required provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("required");
  await page.reload();
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "required");
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "legacy");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(4);
  expect((requiredAt(api.writes, 3, "explicit legacy provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("legacy");
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

test("a used profile name is named in the editor, which keeps what was typed", async ({ page }) => {
  await installProviderApi(page);
  await page.route("**/api/v1/providers", route => route.request().method() !== "POST" ? route.fallback() : route.fulfill({ status: 409, json: {
    error: "Error", message: "Another provider profile already uses this name. Choose a different name.", details: { code: "provider_name_taken" }
  } }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await page.locator("#newProviderButton").click();
  const name = page.locator("#providerName input");
  await name.fill("Text A");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());

  await expect(page.locator("#providerDialog")).toContainText("Another provider profile already uses this name. Choose a different name.");
  await expect(page.locator("#providerDialog")).toBeVisible();
  await expect(name).toHaveValue("Text A");
  await expect(name).toBeFocused();
});

test("only an explicit model choice switches sampling, limits and verification together", async ({ page }) => {
  const api = await installProviderApi(page);
  const profile = requiredAt(api.providers, 0, "native provider");
  Object.assign(profile, {
    providerType: "openai", defaultModel: "gpt-4o",
    configuration: { textResponseFormatPolicy: "legacy" },
    responseFormatCapability: { ...capability("verified"), model: "gpt-4o" }
  });
  await page.route("**/api/v1/providers/*/models?*", route => route.fulfill({ json: { models: [
    { id: "large", displayName: "Large window", loaded: false, contextLength: 8000000 },
    { id: "small", displayName: "Tiny window", loaded: false, contextLength: 900 },
    { id: "o3", displayName: "Smaller reasoning model", loaded: true, contextLength: 4096 },
    { id: "gpt-4o", instanceId: "different-instance", displayName: "Loaded alias", loaded: true, contextLength: 16384 }
  ] } }));
  await page.setViewportSize({ width: 1440, height: 1440 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  const model = page.locator("#providerDefaultModel input");
  const context = page.locator("#providerContextTokens input");
  const output = page.locator("#providerOutputTokens input");
  const temperature = page.locator("#providerTemperature input");
  const policy = page.locator("#providerResponseFormatPolicy");
  const evidence = page.locator("#providerResponseFormatCapability");
  const originalEvidence = await evidence.textContent() ?? "";
  await model.click();
  await expect(page.getByRole("button", { name: /Loaded alias/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(model).toHaveValue("gpt-4o");
  await expect(temperature).toBeVisible();
  await expect(context).toHaveValue("32768");
  await expect(policy).toHaveJSProperty("value", "legacy");
  await expect(evidence).toHaveText(originalEvidence);
  await model.click();
  await page.getByRole("button", { name: /Large window/ }).click();
  await expect(context).toHaveValue("4000000");
  await expect(page.locator("#providerContextSource")).toContainText(/8,?000,?000/);
  await model.click();
  await page.getByRole("button", { name: /Tiny window/ }).click();
  await expect(page.locator("#providerContextSource")).toContainText(/below the profile minimum/);
  await expect(context).toBeEditable();
  await model.click();
  await page.getByRole("button", { name: /Smaller reasoning model/ }).click();
  await expect(model).toHaveValue("o3");
  await expect(temperature).toBeHidden();
  await expect(context).toHaveValue("4096");
  await expect(output).toHaveValue("2048");
  await expect(policy).toHaveJSProperty("value", "legacy");
  await expect(evidence).toContainText(/unknown/i);
  await captureEvidence(page, { path: "test-results/provider-model-persistence/native-selected.png", animations: "disabled" });

  await model.click();
  await page.locator("#providerCustomModel input").fill("gpt-4.1-custom");
  await page.locator("#applyCustomProviderModel").click();
  await expect(model).toHaveValue("gpt-4.1-custom");
  await expect(temperature).toBeVisible();
  await expect(context).toBeEditable();
  await expect(context).toHaveValue("32768");
  await expect(output).toHaveValue("4096");
  await expect(evidence).toContainText(/unknown/i);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({
    defaultModel: "gpt-4.1-custom", contextWindowTokens: 32768, maxOutputTokens: 4096,
    configuration: { textResponseFormatPolicy: "legacy" }
  });
  await page.reload();
  await openTextAProviderEditor(page);
  await expect(model).toHaveValue("gpt-4.1-custom");
  await expect(temperature).toBeVisible();
  await expect(context).toHaveValue("32768");
  // A stale summary for the previous saved model cannot verify this custom ID.
  await expect(evidence).toContainText(/unknown/i);
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

const studioLimits = (maximumTokens: number, loadedTokens?: number) => ({ maximumTokens, ...(loadedTokens ? { loadedTokens } : {}), source: "lmstudio_model_list" });
const studioModel = (id: string, limits?: ReturnType<typeof studioLimits>) => ({ id, instanceId: id, displayName: id, loaded: Boolean(limits?.loadedTokens),
  contextLength: Math.min(limits?.loadedTokens ?? Infinity, limits?.maximumTokens ?? 0), ...(limits ? { contextLimits: limits } : {}) });

for (const width of [1440, 390]) {
  test(`a saved profile that allows more than its model holds is named and corrected only on save at ${width}px`, async ({ page }) => {
    const api = await installProviderApi(page);
    Object.assign(requiredAt(api.providers, 0, "compatible provider"), { providerType: "openai_compatible", baseUrl: "https://studio.invalid/v1", contextWindowTokens: 100000, maxOutputTokens: 25000,
      configuration: { compatibleServer: "lmstudio", textResponseFormatPolicy: "legacy" } });
    let limits: ReturnType<typeof studioLimits> | undefined = studioLimits(8192, 8192);
    await page.route("**/api/v1/providers/*/models?*", route => route.fulfill({ json: { models: [studioModel("safe-model", limits)] } }));
    await page.setViewportSize({ width, height: 1100 });
    await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
    const card = page.locator("[data-readiness-context]"), notice = page.locator("#providerContextNotice");
    const context = page.locator("#providerContextTokens input"), output = page.locator("#providerOutputTokens input");
    await expect(page.locator("#providerProfileList").getByText("Text A", { exact: true })).toBeVisible();
    await expect(card).toBeEmpty();
    await page.locator("#checkTextProviderInventory").click();
    await expect(card).toHaveText("The context window of 100,000 tokens is larger than the model holds: safe-model is loaded with 8,192 tokens."
      + " The maximum output of 25,000 tokens leaves no room for the prompt in 8,192. Reported by LM Studio's own model list.");
    await captureEvidence(page.locator('[data-provider-readiness="text"]'), { path: `test-results/context-limits/card-${width}.png` });

    // The check on the card belongs to the saved profile, so its editor knows it without another request.
    await openTextAProviderEditor(page);
    await expect(notice).toContainText("larger than the model holds");
    await expect(context).toHaveValue("100000");
    await expect(output).toHaveValue("25000");
    // The model is loaded again with less than it supports. A refresh replaces the evidence and leaves the fields alone.
    limits = studioLimits(131072, 16384);
    await page.locator("#refreshProviderModels").click();
    await expect(notice).toContainText("safe-model is loaded with 16,384 tokens and supports up to 131,072.");
    await page.keyboard.press("Escape");
    await expect(page.locator("#providerModelDialog")).toBeHidden();
    await expect(context).toHaveValue("100000");
    const correct = notice.getByRole("button", { name: "Use 16,384 context and 8,192 output" });
    await correct.scrollIntoViewIfNeeded();
    await captureEvidence(page, { path: `test-results/context-limits/saved-warning-${width}.png`, animations: "disabled" });
    expect((await notice.boundingBox())!.width).toBeLessThanOrEqual(width);
    await correct.click();
    await expect(notice.getByRole("button")).toBeHidden();
    await expect(page.locator("#providerContextNoticeText")).toHaveText("Filled in: context window 16,384 tokens, maximum output 8,192 tokens. Save the profile to keep them.");
    await expect(notice).toBeFocused();
    await expect(context).toHaveValue("16384");
    await expect(output).toHaveValue("8192");
    await expect(context).toBeEditable();
    await captureEvidence(page, { path: `test-results/context-limits/saved-corrected-${width}.png`, animations: "disabled" });
    expect(api.writes).toHaveLength(0);
    // An output that a person raises again is judged again, by itself.
    await output.fill("16000");
    await expect(notice).toContainText("The maximum output of 16,000 tokens leaves no room for the prompt in 16,384.");
    await notice.getByRole("button", { name: "Use 8,192 output" }).click();
    await page.locator("#saveProvider").click();
    await expect.poll(() => api.writes.length).toBe(1);
    expect(api.writes[0]).toMatchObject({ contextWindowTokens: 16384, maxOutputTokens: 8192 });

    await page.reload();
    await openTextAProviderEditor(page);
    await expect(context).toHaveValue("16384");
    await expect(notice).toBeHidden();
    await page.locator("#refreshProviderModels").click();
    await expect(page.locator("#providerContextSource")).toHaveText("safe-model is loaded with 16,384 tokens and supports up to 131,072.");
    await expect(notice).toBeHidden();
    // Without a size there is no claim, and the fields stay free.
    limits = undefined;
    await page.locator("#refreshProviderModelDialog").click();
    await expect(page.locator("#providerContextSource")).toHaveText("The endpoint did not advertise a context length for this model; enter it manually.");
    await page.keyboard.press("Escape");
    await context.fill("200000");
    await expect(notice).toBeHidden();
    expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
  });
}

test("a saved profile reports sizes for a server that is chosen but not saved", async ({ page }) => {
  const api = await installProviderApi(page);
  Object.assign(requiredAt(api.providers, 0, "compatible provider"), { providerType: "openai_compatible", baseUrl: "https://studio.invalid/v1", contextWindowTokens: 100000, maxOutputTokens: 25000,
    configuration: { textResponseFormatPolicy: "legacy" } });
  const asked: (string | null)[] = [];
  await page.route("**/api/v1/providers/*/models?*", route => {
    // As on the server: the saved profile has no name, so only the choice in the form brings the sizes.
    const choice = new URL(route.request().url()).searchParams.get("compatibleServer");
    asked.push(choice);
    return route.fulfill({ json: { models: [choice === "lmstudio" ? studioModel("safe-model", studioLimits(8192, 8192)) : studioModel("safe-model")] } });
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  const notice = page.locator("#providerContextNotice"), note = page.locator("#providerChatServerNote"), source = page.locator("#providerContextSource");
  const refresh = async () => {
    await page.locator("#refreshProviderModels").click();
    await expect(page.locator("#providerModelPickerStatus")).toHaveClass(/success/u);
    await page.keyboard.press("Escape");
    await expect(page.locator("#providerModelDialog")).toBeHidden();
  };
  await refresh();
  await expect(source).toContainText("If the server is LM Studio, choose it under Server software and refresh the models.");
  await page.locator("#providerChatServer").scrollIntoViewIfNeeded();
  await chooseOption(page.locator("#providerChatServer"), "lmstudio");
  await expect(note).toContainText("Refresh the models");
  await refresh();
  await expect(notice).toContainText("larger than the model holds: safe-model is loaded with 8,192 tokens.");
  await expect(note).not.toContainText("Refresh the models");
  // The check on the card speaks for the saved profile, which still has no name.
  await expect(page.locator("[data-readiness-context]")).toBeEmpty();
  // Taking the choice back is a choice as well.
  await chooseOption(page.locator("#providerChatServer"), "");
  await refresh();
  await expect(notice).toBeHidden();
  expect(asked).toEqual([null, "lmstudio", null]);
  expect(api.writes).toHaveLength(0);
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

test("a new profile follows the chosen model, and a size never moves to another model or endpoint", async ({ page }) => {
  const api = await installProviderApi(page);
  const discoveries: Record<string, unknown>[] = [];
  await page.route("**/api/v1/providers/discover-models", route => {
    const body = route.request().postDataJSON() as Record<string, any>;
    discoveries.push(body);
    const named = body.configuration?.compatibleServer === "lmstudio";
    return route.fulfill({ json: { models: named
      ? [studioModel("small", studioLimits(8192, 8192)), studioModel("reduced", studioLimits(131072, 16384)), studioModel("unknown")]
      : [studioModel("small"), studioModel("reduced"), studioModel("unknown")] } });
  });
  await page.route("**/api/v1/providers", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    api.writes.push(body);
    const saved = { ...requiredAt(api.providers, 0, "provider"), ...body, id: "22222222-2222-4222-8222-222222222222", isDefault: false, hasApiKey: false } as Provider;
    api.providers.push(saved);
    return route.fulfill({ status: 201, json: saved });
  });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await page.locator("#newProviderButton").click();
  await page.locator("#providerName input").fill("Studio");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await page.locator("#providerBaseUrl input").fill("https://studio.invalid/v1");
  await page.locator("#providerAdvancedSettings > summary").click();
  const context = page.locator("#providerContextTokens input"), output = page.locator("#providerOutputTokens input");
  const source = page.locator("#providerContextSource"), notice = page.locator("#providerContextNotice"), model = page.locator("#providerDefaultModel input");
  await context.fill("100000");
  await output.fill("25000");
  const choose = async (name: string) => {
    await model.click();
    await page.locator("#providerModelPickerList").getByRole("button", { name: new RegExp(name) }).click();
    await expect(model).toHaveValue(name);
  };

  // An unnamed server gives no size: nothing is claimed or changed, and the way to LM Studio's own list is named.
  await choose("small");
  await expect(source).toContainText("If the server is LM Studio, choose it under Server software and refresh the models.");
  await expect(context).toHaveValue("100000");
  await expect(notice).toBeHidden();
  await chooseOption(page.locator("#providerChatServer"), "lmstudio");
  await expect(page.locator("#providerChatServerNote")).toContainText("Refresh the models");
  await page.locator("#refreshProviderModels").click();
  await expect(notice).toContainText("small is loaded with 8,192 tokens");
  await page.keyboard.press("Escape");
  await expect(page.locator("#providerChatServerNote")).not.toContainText("Refresh the models");
  await expect(context).toHaveValue("100000");

  // Choosing a model applies its size, says so, and gives the entered values back for a model without one.
  await choose("reduced");
  await expect(notice).toBeHidden();
  await expect(context).toHaveValue("16384");
  await expect(output).toHaveValue("8192");
  await expect(source).toHaveText("Set by the model: reduced is loaded with 16,384 tokens and supports up to 131,072.");
  await expect(page.locator("#providerEditorStatus")).toHaveText("reduced selected as the profile default. Its context window is 16,384 tokens and the maximum output is now 8,192. Save the profile to keep this change.");
  await choose("unknown");
  await expect(context).toHaveValue("100000");
  await expect(context).toBeEditable();
  await expect(notice).toBeHidden();
  await model.click();
  await page.locator("#providerCustomModel input").fill("small-by-hand");
  await page.locator("#applyCustomProviderModel").click();
  await expect(context).toHaveValue("100000");
  await expect(notice).toBeHidden();

  // The list of one endpoint says nothing about another one.
  await choose("small");
  await expect(context).toHaveValue("8192");
  await page.locator("#providerBaseUrl input").fill("https://other.invalid/v1");
  await page.locator("#providerBaseUrl input").blur();
  await expect(model).toHaveValue("");
  await expect(context).toBeEditable();
  await expect(notice).toBeHidden();
  await context.fill("100000");
  await output.fill("25000");
  await choose("small");
  await expect(context).toHaveValue("8192");
  await expect(output).toHaveValue("4096");
  await captureEvidence(page, { path: "test-results/context-limits/new-chosen.png", animations: "disabled" });
  expect(api.writes).toHaveLength(0);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({ defaultModel: "small", contextWindowTokens: 8192, maxOutputTokens: 4096 });
  expect(discoveries.map(item => item.baseUrl)).toEqual(["https://studio.invalid/v1", "https://studio.invalid/v1", "https://other.invalid/v1"]);
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

for (const providerType of ["openai", "openai_compatible"]) {
  test(`Nexus disables imported streaming after save and reload for ${providerType}`, async ({ page }) => {
    const api = await installProviderApi(page);
    const profile = requiredAt(api.providers, 0, "imported profile");
    profile.providerType = providerType;
    profile.configuration = { streamingSupport: true };
    await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
    await openTextAProviderEditor(page);
    await expect(page.locator("#providerStreaming input")).toBeChecked();
    await tick(page.locator("#providerStreaming input"), false);
    await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
    await expect.poll(() => api.writes.length).toBe(1);
    expect(api.writes[0]?.configuration).toMatchObject({ streaming: false });
    expect(api.writes[0]?.configuration).not.toHaveProperty("streamingSupport");
    await page.reload();
    await openTextAProviderEditor(page);
    await expect(page.locator("#providerStreaming input")).not.toBeChecked();
    expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
  });
}

test("Nexus explains schema evidence for a different policy after profile reload", async ({ page }) => {
  const api = await installProviderApi(page);
  const profile = requiredAt(api.providers, 0, "saved profile");
  profile.providerType = "openai_compatible";
  const summary = capability("unknown");
  profile.responseFormatCapability = { ...summary,
    operations: summary.operations.map(operation => ({ ...operation, streaming: false, reason: "policy_mismatch" })) };
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  const status = page.locator("#providerResponseFormatCapability");
  await expect(status).toContainText("different schema policy");
  await expect(status).toContainText("Require verified schema");
  await status.scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: `${screenshots}/delivery-policy-mismatch.png`, fullPage: false });
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

test("Nexus fences saved-profile and cached-picker capability evidence after relevant edits", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Verified schema coverage");
  await page.locator("#closeProviderModelDialog").click();

  await page.locator("#providerBaseUrl input").fill("https://edited.invalid");
  await tick(page.locator("#providerStreaming input"), true);
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "required");
  await page.locator("#providerDefaultModel").click();
  await expect(page.getByRole("button",{name:/Safe model/})).toHaveCount(0);
  await page.getByRole("button", { name: /Changed endpoint model/ }).click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await page.locator("#closeProviderModelDialog").click();
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

test("Nexus displays only server capability state and hides policy controls for illustrations", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await expect(page.locator("#providerResponseFormatCapability")).not.toContainText("bounded-digest");
  await page.locator("#providerType").evaluate((control: HTMLSelectElement) => { control.value = "sogni"; control.dispatchEvent(new Event("change", { bubbles: true })); });
  await expect(page.locator("#providerResponseFormatPolicy")).toBeHidden();
  await captureEvidence(page, { path: `${screenshots}/settings-mobile-illustration.png`, fullPage: false });
  expect(requiredAt(api.providers, 0, "fixture provider").responseFormatCapability).toBeUndefined();
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});

test("Nexus fences discovery to the current model configuration and presents finite server statuses", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Verified schema coverage");
  api.setModelCapability(capability("advertised"));
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("advertised");
  api.setModelCapability(capability("unsupported"));
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("tracker schema is incompatible");
  api.setModelCapability({
    ...capability("verified"),
    operations: [
      { ...requiredAt(capability("unsupported").operations, 0, "story") },
      { operation: "choices", streaming: false, status: "verified", reason: "available", ...LEGACY_RESPONSE_FORMAT_IDENTITIES.choices, verifiedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }
    ]
  });
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Mixed schema coverage");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText(/Story whole response · unavailable/i);
  api.setModelCapability(capability("verified", -1));
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText(/expired/i);
  await api.holdNextModelDiscovery();
  await page.locator("#refreshProviderModelDialog").click();
  await page.locator("#closeProviderModelDialog").click();
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "auto");
  await api.resolveHeldModelDiscovery();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});
