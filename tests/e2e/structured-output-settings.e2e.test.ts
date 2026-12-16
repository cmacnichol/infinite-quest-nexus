import { expect, test, type Page } from "@playwright/test";
import { captureEvidence } from "./helpers/evidence.js";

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

const capability = (status: "verified" | "advertised" | "unsupported" | "unknown", expiresInMs = 60_000) => ({
  version: 1,
  model: "safe-model",
  expectedRegistryDigest: "bounded-digest",
  advertisedAt: new Date(Date.now() - 1_000).toISOString(),
  operations: [{ operation: "story", streaming: true, status, reason: status === "unsupported" ? "schema_incompatible" : "available", schemaVersion: "story-native-v1", schemaHash: "1".repeat(64), verifiedAt: status === "verified" ? new Date(Date.now() - 1_000).toISOString() : null, expiresAt: status === "verified" ? new Date(Date.now() + expiresInMs).toISOString() : null }]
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

test("Nexus defaults absent policy to Required while saving explicit compatibility choices", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveValue("required");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(1);
  expect((requiredAt(api.writes, 0, "legacy provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBeUndefined();
  await openTextAProviderEditor(page);
  await page.locator("#providerResponseFormatPolicy").selectOption("auto");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(2);
  expect((requiredAt(api.writes, 1, "automatic provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("auto");
  await page.reload();
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveValue("auto");
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Verified schema coverage");
  await page.locator("#closeProviderModelDialog").click();
  await expect(page.locator("#providerModelDialog")).not.toBeVisible();
  await captureEvidence(page, { path: `${screenshots}/settings-desktop-verified.png`, fullPage: false });
  await page.locator("#providerResponseFormatPolicy").selectOption("required");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await captureEvidence(page, { path: `${screenshots}/settings-desktop-required.png`, fullPage: false });
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(3);
  expect((requiredAt(api.writes, 2, "required provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("required");
  await page.reload();
  await openTextAProviderEditor(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveValue("required");
  await page.locator("#providerResponseFormatPolicy").selectOption("legacy");
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(4);
  expect((requiredAt(api.writes, 3, "explicit legacy provider save").configuration as Record<string, unknown>).textResponseFormatPolicy).toBe("legacy");
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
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
  const model = page.locator("#providerDefaultModel");
  const context = page.locator("#providerContextTokens");
  const output = page.locator("#providerOutputTokens");
  const temperature = page.locator("#providerTemperature");
  const policy = page.locator("#providerResponseFormatPolicy");
  const evidence = page.locator("#providerResponseFormatCapability");
  const originalEvidence = await evidence.innerText();
  await model.click();
  await expect(page.getByRole("button", { name: /Loaded alias/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(model).toHaveValue("gpt-4o");
  await expect(temperature).toBeVisible();
  await expect(context).toHaveValue("32768");
  await expect(policy).toHaveValue("legacy");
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
  await expect(output).toHaveValue("3583");
  await expect(policy).toHaveValue("required");
  await expect(evidence).toContainText(/unknown/i);
  await captureEvidence(page, { path: "test-results/provider-model-persistence/native-selected.png", animations: "disabled" });

  await model.click();
  await page.locator("#providerCustomModel").fill("gpt-4.1-custom");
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
    configuration: { textResponseFormatPolicy: "required" }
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

for (const providerType of ["openai", "openai_compatible"]) {
  test(`Nexus disables imported streaming after save and reload for ${providerType}`, async ({ page }) => {
    const api = await installProviderApi(page);
    const profile = requiredAt(api.providers, 0, "imported profile");
    profile.providerType = providerType;
    profile.configuration = { streamingSupport: true };
    await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`);
    await openTextAProviderEditor(page);
    await expect(page.locator("#providerStreaming")).toBeChecked();
    await page.locator("#providerStreaming").uncheck();
    await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
    await expect.poll(() => api.writes.length).toBe(1);
    expect(api.writes[0]?.configuration).toMatchObject({ streaming: false });
    expect(api.writes[0]?.configuration).not.toHaveProperty("streamingSupport");
    await page.reload();
    await openTextAProviderEditor(page);
    await expect(page.locator("#providerStreaming")).not.toBeChecked();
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

  await page.locator("#providerBaseUrl").fill("https://edited.invalid");
  await page.locator("#providerStreaming").check();
  await page.locator("#providerResponseFormatPolicy").selectOption("required");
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
      { operation: "story", streaming: true, status: "unsupported", reason: "schema_incompatible", schemaVersion: "story-native-v1", schemaHash: "1".repeat(64), verifiedAt: null, expiresAt: null },
      { operation: "choices", streaming: false, status: "verified", reason: "available", schemaVersion: "story-native-v1", schemaHash: "1".repeat(64), verifiedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }
    ]
  });
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("Mixed schema coverage");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("story is unavailable");
  api.setModelCapability(capability("verified", -1));
  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  await api.holdNextModelDiscovery();
  await page.locator("#refreshProviderModelDialog").click();
  await page.locator("#providerResponseFormatPolicy").selectOption("auto");
  await api.resolveHeldModelDiscovery();
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown");
  expect(relevantRuntimeErrors(api.runtimeErrors)).toEqual([]);
});
