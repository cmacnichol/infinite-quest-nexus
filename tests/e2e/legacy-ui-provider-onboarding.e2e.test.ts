import { expect, test, type Page } from "@playwright/test";
import { safeProviderConfigurationSchema, safeProviderProfileViewSchema, type SafeProviderProfileView } from "../../packages/contracts/src/provider-profile-view.js";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { chooseOption } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const now = "2026-10-03T12:00:00.000Z";
const textProfileId = "11111111-1111-4111-8111-111111111111";
const imageProfileId = "22222222-2222-4222-8222-222222222222";
const responseFormatCapability: NonNullable<SafeProviderProfileView["responseFormatCapability"]> = {
  version: 1,
  model: "vendor/story-model",
  expectedRegistryDigest: "synthetic-registry-v1",
  advertisedAt: now,
  operations: [{
    operation: "story",
    streaming: false,
    status: "unknown",
    reason: "not_checked",
    schemaVersion: "story-native-v1",
    schemaHash: "10765575fa1c47721ba4f72f81d918edc2dbf6df288e952f84ae4f485bcc55d7",
    verifiedAt: null,
    expiresAt: null
  }]
};

type Provider = SafeProviderProfileView;
function requiredItem<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Expected item at index ${index}.`);
  return item;
}

function verifiedStoryCapability(verifiedAt: string, expiresAt: string): NonNullable<Provider["responseFormatCapability"]> {
  const storyOperation = responseFormatCapability.operations.find(operation => operation.operation === "story");
  if (!storyOperation?.schemaVersion || !storyOperation.schemaHash) throw new Error("Synthetic story capability fixture is incomplete.");
  return {
    ...responseFormatCapability,
    operations: [{
      operation: "story",
      streaming: false,
      status: "verified",
      reason: null,
      schemaVersion: storyOperation.schemaVersion,
      schemaHash: storyOperation.schemaHash,
      verifiedAt,
      expiresAt
    }]
  };
}
const unexpectedRequestsByPage = new WeakMap<Page, string[]>();
const runtimeErrorsByPage = new WeakMap<Page, string[]>();

function providerConfiguration(value: unknown): Provider["configuration"] {
  const configuration = value && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
  if (configuration.textExecutionOverrides === null) delete configuration.textExecutionOverrides;
  return safeProviderConfigurationSchema.parse(configuration);
}

function providerFixture(overrides: Partial<Provider> = {}): Provider {
  return safeProviderProfileViewSchema.parse({
    id: textProfileId,
    name: "Synthetic story endpoint",
    providerType: "openrouter",
    providerRole: "text",
    baseUrl: "https://text.example.test/api/v1",
    defaultModel: "vendor/story-model",
    textSelection: { kind: "model", modelId: "vendor/story-model" },
    contextWindowTokens: 32768,
    maxOutputTokens: 4096,
    temperature: 0.8,
    requestTimeoutMs: 300000,
    configuration: { textResponseFormatPolicy: "required" },
    enabled: true,
    isDefault: true,
    healthStatus: "healthy",
    consecutiveFailures: 0,
    lastHealthCheckAt: now,
    lastHealthError: null,
    responseFormatCapability,
    hasApiKey: true,
    createdAt: now,
    updatedAt: now,
    ...overrides
  });
}

async function installProviderApi(page: Page, options: { providers?: Provider[]; failFirstInventory?: boolean; failFirstListAfterWrite?: boolean; compatibleServer?: "omlx"; inventoryModelIds?: string[]; holdFirstModelListResponse?: boolean } = {}) {
  const providers = options.providers || [providerFixture()];
  const writes: Array<{ method: string; body: Record<string, unknown> }> = [];
  const discoveries: Record<string, unknown>[] = [];
  const requests: Array<{ method: string; path: string }> = [];
  const inventoryResponses: Array<{ profileId: string; modelIds: string[] }> = [];
  const completedInventoryResponses: Array<{ profileId: string; modelIds: string[] }> = [];
  const unexpectedRequests: string[] = [];
  const runtimeErrors: string[] = [];
  const startup = quietLeafApiPayloads();
  let inventoryCalls = 0;
  let modelListCalls = 0;
  let listCalls = 0;
  let resumeFirstModelListResponse = () => {};
  const firstModelListResponseGate = new Promise<void>(resolve => { resumeFirstModelListResponse = resolve; });
  page.on("pageerror", error => runtimeErrors.push(error.message));
  unexpectedRequestsByPage.set(page, unexpectedRequests);
  runtimeErrorsByPage.set(page, runtimeErrors);

  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    requests.push({ method, path });
    const send = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (path === "/api/v1/meta" && method === "GET") return send({ application: { version: "synthetic" }, capabilities: { nativeTextExecutionPlans: true } });
    if (path === "/api/v1/session" && method === "GET") return send(startup.session);
    if (path === "/api/v1/worlds" && method === "GET") return send({ worlds: [] });
    if (path === "/api/v1/campaigns" && method === "GET") return send({ campaigns: [] });
    if (path === "/api/v1/dashboard/stats" && method === "GET") return send({ worlds: { available: 0, total: 0, published: 0 }, campaigns: { open: 0, total: 0 }, turns: { accepted: 0 }, providerCosts: { totals: [] } });
    if (path === "/api/v1/providers" && method === "GET") {
      listCalls += 1;
      if (options.failFirstListAfterWrite && writes.length && listCalls === 2) return send({ code: "synthetic_refresh_failed", message: "Synthetic provider list refresh failed." }, 503);
      return send({ providers });
    }
    if (path === "/api/v1/providers" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push({ method, body });
      const created = providerFixture({
        id: body.providerRole === "image" ? imageProfileId : `44444444-4444-4444-8444-${String(writes.length).padStart(12, "0")}`,
        name: String(body.name),
        providerType: body.providerType as Provider["providerType"],
        providerRole: body.providerRole as Provider["providerRole"],
        baseUrl: String(body.baseUrl),
        defaultModel: String(body.defaultModel ?? ""),
        ...(body.textSelection ? { textSelection: body.textSelection as Provider["textSelection"] }
          : body.providerType === "openai" ? { textSelection: { kind: "model", modelId: String(body.defaultModel) } as const } : {}),
        contextWindowTokens: Number(body.contextWindowTokens ?? 32768),
        maxOutputTokens: Number(body.maxOutputTokens ?? 4096),
        temperature: Number(body.temperature ?? 0.8),
        requestTimeoutMs: Number(body.requestTimeoutMs ?? 300000),
        configuration: providerConfiguration(body.configuration),
        enabled: Boolean(body.enabled),
        isDefault: Boolean(body.isDefault),
        hasApiKey: Boolean(body.apiKey),
        lastHealthCheckAt: null,
        responseFormatCapability: undefined
      });
      providers.push(created);
      return send(created, 201);
    }
    const profileMatch = path.match(/^\/api\/v1\/providers\/([^/]+)$/u);
    if (profileMatch && method === "PATCH") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push({ method, body });
      const profile = providers.find(item => item.id === profileMatch[1]);
      if (!profile) {
        unexpectedRequests.push(`${method} ${path} referenced an unknown synthetic profile`);
        return route.abort();
      }
      Object.assign(profile, {
        name: String(body.name),
        baseUrl: String(body.baseUrl),
        defaultModel: String(body.defaultModel ?? ""),
        ...(body.textSelection ? { textSelection: body.textSelection as Provider["textSelection"] } : {}),
        ...(body.contextWindowTokens !== undefined ? { contextWindowTokens: Number(body.contextWindowTokens) } : {}),
        ...(body.maxOutputTokens !== undefined ? { maxOutputTokens: Number(body.maxOutputTokens) } : {}),
        ...(body.temperature !== undefined ? { temperature: Number(body.temperature) } : {}),
        requestTimeoutMs: Number(body.requestTimeoutMs ?? profile.requestTimeoutMs),
        configuration: providerConfiguration(body.configuration),
        enabled: Boolean(body.enabled),
        isDefault: Boolean(body.isDefault),
        hasApiKey: body.apiKey ? true : profile.hasApiKey,
        updatedAt: new Date(Date.now() + 1000).toISOString(),
        responseFormatCapability: undefined
      });
      return send(safeProviderProfileViewSchema.parse(profile));
    }
    if (path === "/api/v1/providers/discover-models" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      discoveries.push(body);
      inventoryCalls += 1;
      if (options.failFirstInventory && inventoryCalls === 1) return send({ code: "provider_unavailable", message: "Synthetic model inventory unavailable." }, 503);
      if (body.providerType === "manifest") return send({ models: [
        { id: "auto", displayName: "Automatic routing", loaded: false, instanceId: "auto", contextLength: 0 },
        { id: "vendor/a", displayName: "A named model", loaded: true, instanceId: "vendor/a", contextLength: 65536 },
        { id: "vendor/b", displayName: "Another named model", loaded: true, instanceId: "vendor/b", contextLength: 65536 }
      ] });
      const image = body.providerRole === "image";
      return send({ models: [{ id: image ? "vendor/synthetic-image" : "vendor/discovered-story", displayName: image ? "Synthetic image model" : "Synthetic story model", loaded: true, instanceId: image ? "vendor/synthetic-image" : "vendor/discovered-story", contextLength: 65536,
        ...(options.compatibleServer ? { compatibleServer: options.compatibleServer } : {}) }] });
    }
    const modelsMatch = path.match(/^\/api\/v1\/providers\/([^/]+)\/models$/u);
    if (modelsMatch && method === "GET") {
      const profileId = modelsMatch[1];
      if (!profileId) {
        unexpectedRequests.push(`${method} ${path} did not include a profile ID`);
        return route.abort();
      }
      inventoryCalls += 1;
      if (options.failFirstInventory && inventoryCalls === 1) return send({ code: "provider_unavailable", message: "Synthetic model inventory unavailable." }, 503);
      const profile = providers.find(item => item.id === profileId);
      const modelIds = options.inventoryModelIds ?? (profile?.defaultModel ? [profile.defaultModel] : []);
      inventoryResponses.push({ profileId, modelIds });
      modelListCalls += 1;
      if (options.holdFirstModelListResponse && modelListCalls === 1) await firstModelListResponseGate;
      completedInventoryResponses.push({ profileId, modelIds });
      return send({ models: modelIds.map(id => ({ id, displayName: "Synthetic inventory model", loaded: true, instanceId: id, contextLength: 65536 })) });
    }
    const presetListMatch = path.match(/^\/api\/v1\/providers\/([^/]+)\/presets$/u);
    if (presetListMatch && method === "GET") return send({ presets: [{ slug: "nexus-story", name: "Nexus Story", status: "active", designatedVersionId: "synthetic-v1", updatedAt: now }], totalCount: 1, offset: 0, nextOffset: null });
    if (/^\/api\/v1\/providers\/[^/]+\/presets\/nexus-story$/u.test(path) && method === "GET") return send({ slug: "nexus-story", name: "Nexus Story", versionId: "synthetic-v1", version: 1, standardPrompt: "Synthetic preset prompt.", candidateModelIds: ["vendor/story-model"], providerPolicy: {}, excludedProviderSlugs: [], parameters: {}, limits: { configuredMaxTokens: null, configuredMaxCompletionTokens: null, effectiveMaxOutputTokens: null, contextWindowTokens: { status: "unknown", value: null } }, responseFormat: { mode: "json_schema", assurance: "trusted_preset" } });

    unexpectedRequests.push(`${method} ${path}`);
    return route.abort();
  });
  return { providers, writes, discoveries, requests, inventoryResponses, completedInventoryResponses, unexpectedRequests, runtimeErrors, getInventoryCalls: () => inventoryCalls, getModelListCalls: () => modelListCalls, releaseFirstModelListResponse: () => resumeFirstModelListResponse() };
}

test.afterEach(async ({ page }) => {
  expect(unexpectedRequestsByPage.get(page) || []).toEqual([]);
  expect(runtimeErrorsByPage.get(page) || []).toEqual([]);
});

async function selectDiscoveredModel(page: Page, expectedName: RegExp) {
  await page.locator("#providerDefaultModel").click();
  await page.getByRole("button", { name: expectedName }).click();
}

async function openNewProvider(page: Page) {
  if (!page.url().includes("/app/settings?section=providers")) await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.getByRole("button", { name: "New provider profile" }).click();
  await expect(page.locator("#providerDialog")).toBeVisible();
}

test("offers Manifest auto first and saves the user's explicit limits with Legacy JSON", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [] });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Manifest story");
  await chooseOption(page.locator("#providerType"), "manifest");
  await page.locator("#providerBaseUrl input").fill("https://gateway.example.test/v1");
  await page.locator("#providerAdvancedSettings > summary").click();
  await page.locator("#providerContextTokens input").fill("26214");
  await page.locator("#providerOutputTokens input").fill("3000");
  await page.locator("#providerDefaultModel").click();
  const first = page.locator("#providerModelPickerList .provider-model-choice").first();
  await expect(first).toContainText("Automatic routing");
  await captureEvidence(page.locator("#providerModelDialog"), { path: "test-results/manifest-response-integrity/auto-picker.png" });
  await first.click();
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "legacy");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("26214");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("3000");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({ defaultModel: "auto", contextWindowTokens: 26214,
    maxOutputTokens: 3000, configuration: { textResponseFormatPolicy: "legacy" } });
});

test("a named Manifest profile can require verified schemas without automatic downgrade", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [] });
  await page.setViewportSize({ width: 1440, height: 1250 });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Named gateway");
  await chooseOption(page.locator("#providerType"), "manifest");
  await page.locator("#providerBaseUrl input").fill("https://gw.test/v1");
  await page.locator("#providerAdvancedSettings > summary").click();
  await page.locator("#providerDefaultModel").click();
  await page.locator("#providerModelPickerList .provider-model-choice").filter({ hasText: "vendor/a" }).first().click();
  const policy = page.locator("#providerResponseFormatPolicy");
  await expect(policy).toHaveJSProperty("disabled", false);
  await expect(policy).toHaveJSProperty("value", "legacy");
  await expect(policy.locator('wa-option[value="auto"]')).toHaveJSProperty("disabled", true);
  await expect(page.locator("#providerResponseFormatPolicyNote")).toContainText("upstream");
  await chooseOption(policy, "required");
  await page.locator("#providerDefaultModel").click();
  await page.locator("#providerModelPickerList .provider-model-choice").filter({ hasText: "vendor/b" }).first().click();
  await expect(policy).toHaveJSProperty("value", "required");
  await captureEvidence(page, { path: "test-results/manifest-verified-routes/named-schema.png", fullPage: true });
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({ defaultModel: "vendor/b", configuration: { textResponseFormatPolicy: "required" } });
});

test("native reasoning follows model support and keeps explicit output budgets", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [] });
  await page.setViewportSize({ width: 1440, height: 1440 });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("OpenAI story");
  await chooseOption(page.locator("#providerType"), "openai");
  await page.locator("#providerAdvancedSettings > summary").click();
  const output = page.locator("#providerOutputTokens input");
  const context = page.locator("#providerContextTokens input");
  const effort = page.locator("#providerReasoningEffort");
  await expect(output).toHaveValue("25000");
  await expect(page.locator("#providerReasoningNote")).toContainText("25,000");
  await expect(context).toHaveValue("40960");
  await context.fill("16384");
  await expect(output).toHaveValue("4096");
  await context.fill("32768");
  await expect(output).toHaveValue("20480");
  await context.fill("40960");
  await expect(output).toHaveValue("25000");
  await expect(effort).toBeHidden();
  const choose = async (id: string) => {
    await page.locator("#providerDefaultModel").click();
    await page.locator("#providerCustomModel input").fill(id);
    await page.locator("#applyCustomProviderModel").click();
  };
  await choose("gpt-5.4");
  await expect(effort).toHaveJSProperty("value", "");
  await expect(effort.locator("wa-option")).toHaveText(["Model default", "none", "low", "medium", "high", "xhigh"]);
  await chooseOption(effort, "high");
  await effort.scrollIntoViewIfNeeded();
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-native-reasoning/desktop.png" });
  await output.fill("4096");
  await choose("gpt-4o");
  await expect(effort).toBeHidden();
  await choose("gpt-5.4");
  await expect(effort).toHaveJSProperty("value", "");
  await chooseOption(effort, "low");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({ defaultModel: "gpt-5.4", maxOutputTokens: 4096, configuration: { reasoningEffort: "low" } });
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(effort).toHaveJSProperty("value", "low");
  await expect(output).toHaveValue("4096");
  await page.setViewportSize({ width: 390, height: 844 });
  await context.evaluate(element => element.scrollIntoView({ block: "center" }));
  await expect(effort).toBeInViewport();
  await captureEvidence(page, { path: "test-results/provider-native-reasoning/phone.png" });
  await chooseOption(effort, "");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(requiredItem(api.writes, 1).body.configuration).not.toHaveProperty("reasoningEffort");
});

test("compatible Chat presets follow explicit server choices and preserve individual overrides", async ({ page }) => {
  const api = await installProviderApi(page);
  await openNewProvider(page);
  const preset = page.locator("#providerChatPreset");
  await expect(preset).toBeHidden();
  await page.locator("#providerName input").fill("Local Chat");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("25000");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("40960");
  await page.locator("#providerAdvancedSettings > summary").click();
  await page.locator("#providerContextTokens input").fill("16384");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("4096");
  await page.locator("#providerBaseUrl input").fill("https://lmstudio.example.test/v1");
  await selectDiscoveredModel(page, /Synthetic story model/);
  await expect(preset).toHaveJSProperty("value", "modern");
  const policy = page.locator("#providerResponseFormatPolicy");
  await expect(policy).toHaveJSProperty("value", "legacy");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("25000");
  await expect(page.locator("#providerTemperature")).toBeHidden();
  await page.locator("#providerChatOverrides > summary").click();
  const usage = page.locator("#providerChatUsage input");
  const jsonObject = page.locator("#providerChatJsonObject input");
  await expect(usage).not.toBeChecked();
  const server = page.locator("#providerChatServer");
  await expect(server).toHaveJSProperty("value", "");
  // A new profile has no choices of its own yet, so naming the server fills in what we recommend for it.
  await chooseOption(server, "omlx");
  await expect(usage).toBeChecked();
  await expect(policy).toHaveJSProperty("value", "auto");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("25000");
  await page.locator("#providerChatOverrides > summary").click();
  await page.locator("#providerOutputTokens").scrollIntoViewIfNeeded();
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-chat-presets/omlx-default.png" });
  await page.locator("#providerChatOverrides > summary").click();
  await chooseOption(server, "lmstudio");
  await expect(policy).toHaveJSProperty("value", "legacy");
  await expect(jsonObject).not.toBeChecked();
  await expect(usage).toBeChecked();
  await page.locator("#providerChatSettings").scrollIntoViewIfNeeded();
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-chat-presets/modern.png" });
  await chooseOption(preset, "legacy");
  await expect(page.locator("#providerTemperature")).toBeVisible();
  await expect(page.locator("#providerChatToken")).toHaveJSProperty("value", "max_tokens");
  await expect(page.locator("#providerChatRole")).toHaveJSProperty("value", "system");
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-chat-presets/legacy.png" });
  await chooseOption(page.locator("#providerChatRole"), "developer");
  // An ordinary click waits until the list above has closed.
  await page.getByText("Request usage when streaming").click();
  await expect(usage).not.toBeChecked();
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body.maxOutputTokens).toBe(25_000);
  expect(requiredItem(api.writes, 0).body.configuration).toMatchObject({
    textResponseFormatPolicy: "legacy", compatibleServer: "lmstudio", chatCompletions: { preset: "legacy", instructionRole: "developer", streamUsageOption: false }
  });
});

test("the server is suggested from its model list, saved only when chosen, and cleared again", async ({ page }) => {
  const api = await installProviderApi(page, { compatibleServer: "omlx" });
  await openNewProvider(page);
  const server = page.locator("#providerChatServer"), note = page.locator("#providerChatServerNote");
  await page.locator("#providerName input").fill("Named server");
  await expect(server).toBeHidden();
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await page.locator("#providerBaseUrl input").fill("https://omlx.example.test/v1");
  await selectDiscoveredModel(page, /Synthetic story model/);
  await page.locator("#providerAdvancedSettings").evaluate((element: HTMLDetailsElement) => { element.open = true; });
  // The list only suggests it: a gateway can pass on the list of a server behind it.
  await expect(server).toHaveJSProperty("value", "");
  await expect(note).toContainText("this server is oMLX");
  await page.locator("#providerBaseUrl input").fill("https://other.example.test/v1");
  await page.locator("#providerBaseUrl input").blur();
  await expect(note).toBeEmpty();
  // By keyboard: Enter chooses the option and must not send the form.
  await server.locator('[part~="combobox"]').click();
  await expect(server).toHaveJSProperty("open", true);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(server).toHaveJSProperty("value", "omlx");
  await expect(server).toHaveJSProperty("open", false);
  expect(api.writes).toHaveLength(0);
  await expect(note).toContainText("plain JSON");
  await server.scrollIntoViewIfNeeded();
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-chat-presets/omlx-server.png" });
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body.configuration).toMatchObject({ compatibleServer: "omlx" });
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).last().click();
  await page.locator("#providerAdvancedSettings").evaluate((element: HTMLDetailsElement) => { element.open = true; });
  await expect(server).toHaveJSProperty("value", "omlx");
  await expect(note).not.toContainText("queued turns");
  // On an existing profile the name changes alone. Only the button changes the other fields.
  const saved = requiredItem(api.writes, 0).body.configuration as Record<string, unknown>;
  expect(saved).toMatchObject({ textResponseFormatPolicy: "auto", chatCompletions: { preset: "modern", streamUsageOption: true } });
  await chooseOption(server, "");
  await expect(note).toHaveText("The other fields stay as they are unless you apply the recommended settings. Let queued turns finish before you save this change.");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);
  const { compatibleServer: _named, ...unnamed } = saved;
  expect(requiredItem(api.writes, 1).body.configuration).toEqual(unnamed);

  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).last().click();
  await page.locator("#providerAdvancedSettings").evaluate((element: HTMLDetailsElement) => { element.open = true; });
  await chooseOption(server, "lmstudio");
  await expect(note).toContainText("The other fields stay as they are");
  await server.scrollIntoViewIfNeeded();
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/provider-chat-presets/existing-profile.png" });
  await page.getByRole("button", { name: "Apply recommended settings" }).click();
  await expect(note).toHaveText("Let queued turns finish before you save this change.");
  await expect(page.locator("#providerEditorStatus")).toHaveText("Recommended settings for LM Studio (compatible) filled in. Save the profile to keep them.");
  expect(api.writes).toHaveLength(2);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(3);
  expect(requiredItem(api.writes, 2).body.configuration).toMatchObject({ compatibleServer: "lmstudio", textResponseFormatPolicy: "legacy",
    chatCompletions: { preset: "modern", streamUsageOption: true, jsonObject: false } });
});

test("an existing compatible profile keeps the original wire until explicitly changed", async ({ page }) => {
  const profile = providerFixture({ providerType: "openai_compatible", configuration: { textResponseFormatPolicy: "required" } });
  const api = await installProviderApi(page, { providers: [profile] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  const preset = page.locator("#providerChatPreset");
  await expect(preset).toHaveJSProperty("value", "legacy");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body.configuration).not.toHaveProperty("chatCompletions");
  expect(requiredItem(api.writes, 0).body.maxOutputTokens).toBe(4096);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  await chooseOption(preset, "modern");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText("unknown until");
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "required");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(requiredItem(api.writes, 1).body.configuration).toMatchObject({ chatCompletions: { preset: "modern" } });
});

test("provider editor rejects unsafe gateway roots before discovery or save", async ({ page }) => {
  const api = await installProviderApi(page);
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Gateway");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  const base = page.locator("#providerBaseUrl input");
  const warning = page.locator("#providerBaseUrl [data-field-error]");
  await base.fill("https://a.test/?x=1");
  await page.locator("#refreshProviderModels").click();
  await expect(page.locator("#providerModelDialog")).not.toBeVisible();
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("without credentials");
  await expect(page.locator("#providerBaseUrl")).toHaveAttribute("aria-invalid", "true");
  await captureEvidence(page.locator("#providerDialog"), { path: "test-results/phase2a/gateway-validation.png" });
  await base.fill("https://owner:synthetic@gateway.example.test/v1");
  await page.locator("#saveProvider").click();
  await expect(base).toBeFocused();
  await expect(warning).not.toContainText("synthetic");
  expect(api.getInventoryCalls()).toBe(0);
  expect(api.writes).toEqual([]);
  await base.fill("https://gateway.example.test/tenant/v1/");
  await expect(warning).toBeHidden();
  await selectDiscoveredModel(page, /Synthetic story model/);
  await expect.poll(() => api.getInventoryCalls()).toBe(1);
});

test("provider profiles keep endpoint credentials scoped to their selected role", async ({ page }) => {
  const api = await installProviderApi(page);
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Text role synthetic");
  await chooseOption(page.locator("#providerType"), "openrouter");
  await chooseOption(page.locator("#providerRole"), "text");
  await page.locator("#providerBaseUrl input").fill("https://text-role.example.test/v1");
  await page.locator("#providerApiKey input").fill("synthetic-text-secret");
  await selectDiscoveredModel(page, /Synthetic story model/);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);

  await page.getByRole("button", { name: "New provider profile" }).click();
  await expect(page.locator("#providerRole")).toHaveJSProperty("value", "text");
  await page.locator("#providerName input").fill("Image role synthetic");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await chooseOption(page.locator("#providerRole"), "image");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("32768");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("4096");
  await page.locator("#providerBaseUrl input").fill("https://image-role.example.test/v1");
  await page.locator("#providerApiKey input").fill("synthetic-image-secret");

  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);

  expect(requiredItem(api.writes, 0).body).toMatchObject({ providerRole: "text", baseUrl: "https://text-role.example.test/v1", apiKey: "synthetic-text-secret" });
  expect(requiredItem(api.writes, 1).body).toMatchObject({ providerRole: "image", baseUrl: "https://image-role.example.test/v1", apiKey: "synthetic-image-secret" });
  expect(requiredItem(api.writes, 0).body.apiKey).not.toBe(requiredItem(api.writes, 1).body.apiKey);
  expect(requiredItem(api.writes, 1).body.baseUrl).not.toBe(requiredItem(api.writes, 0).body.baseUrl);
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});

test("refreshing a saved model never substitutes another model or rewrites its limits", async ({ page }) => {
  const profile = providerFixture({
    contextWindowTokens: 131072, maxOutputTokens: 70000,
    configuration: { textResponseFormatPolicy: "auto" },
    responseFormatCapability: verifiedStoryCapability(now, "2026-10-04T12:00:00.000Z")
  });
  const inventory = ["other/smaller-model"];
  const api = await installProviderApi(page, { providers: [profile], inventoryModelIds: inventory });
  await page.clock.install({ time: new Date(now) });
  await page.setViewportSize({ width: 1440, height: 1440 });
  await page.goto(`${origin}/nexus/index.html#providers`);
  const edit = async () => {
    await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
    await page.locator("#providerAdvancedSettings > summary").click();
  };
  const expectDraft = async () => {
    await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/story-model");
    await expect(page.locator("#providerContextTokens input")).toHaveValue("131072");
    await expect(page.locator("#providerOutputTokens input")).toHaveValue("70000");
    await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "auto");
  };
  await edit();
  const evidence = page.locator("#providerResponseFormatCapability");
  const originalEvidence = await evidence.textContent() ?? "";
  for (const ids of [["other/smaller-model"], [], ["vendor/story-model"]]) {
    inventory.splice(0, inventory.length, ...ids);
    await page.locator("#refreshProviderModels").click();
    await expect(page.locator("#providerModelPickerStatus")).toContainText(ids.length
      ? "1 model entry found" : "No compatible text models were listed. You can enter a custom model ID.");
    if (!ids.includes("vendor/story-model")) await expect(page.locator("#providerModelPickerStatus")).toContainText("unlisted");
    await page.locator("#closeProviderModelDialog").click();
    await expectDraft();
    await expect(evidence).toHaveText(originalEvidence);
  }
  await captureEvidence(page, { path: "test-results/provider-model-persistence/legacy-preserved.png", animations: "disabled" });
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({
    defaultModel: "vendor/story-model", contextWindowTokens: 131072, maxOutputTokens: 70000,
    textSelection: { kind: "model", modelId: "vendor/story-model" },
    configuration: { textResponseFormatPolicy: "auto" }
  });
  await page.reload();
  await edit();
  await expectDraft();
});

async function delayNextDiscovery(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/providers/discover-models", async route => {
    await gate;
    await route.fallback();
  }, { times: 1 });
  return release;
}

test("delayed discovery and retry keep focus in the custom model ID", async ({ page }) => {
  await installProviderApi(page, { providers: [], failFirstInventory: true });
  await openNewProvider(page);
  await chooseOption(page.locator("#providerType"), "openai");
  const filter = page.locator("#providerModelFilter input");
  const custom = page.locator("#providerCustomModel input");
  const selected = page.locator("#providerDefaultModel input");
  const refresh = page.locator("#refreshProviderModelDialog");
  for (const [trigger, draft, status] of [
    [selected, "vendor/", "unavailable"],
    [refresh, "vendor/custom", "1 model entry found"]
  ] as const) {
    const release = await delayNextDiscovery(page);
    await trigger.click();
    await expect(refresh).toHaveJSProperty("disabled", true);
    if (trigger === selected) {
      await expect(filter).toBeFocused();
      await filter.fill("story");
    }
    await custom.fill(draft);
    release();
    await expect(page.locator("#providerModelPickerStatus")).toContainText(status);
    await expect(custom).toBeFocused();
    await expect(custom).toHaveValue(draft);
    await expect(filter).toHaveValue("story");
  }
  await page.keyboard.type("-model");
  await captureEvidence(page.locator("#providerModelDialog"), { path: "test-results/provider-focus-418/custom-id.png" });
  await page.locator("#applyCustomProviderModel").click();
  await expect(selected).toHaveValue("vendor/custom-model");
});

test("delayed discovery cannot take focus after the picker closes", async ({ page }) => {
  await installProviderApi(page, { providers: [] });
  await openNewProvider(page);
  const release = await delayNextDiscovery(page);
  await page.locator("#providerDefaultModel").click();
  await expect(page.locator("#refreshProviderModelDialog")).toHaveJSProperty("disabled", true);
  await page.locator("#closeProviderModelDialog").click();
  const name = page.locator("#providerName input");
  await name.fill("Local Story");
  release();
  await expect(page.locator("#providerModelPickerStatus")).toContainText("1 model entry found");
  await expect(page.locator("#providerModelDialog")).toBeHidden();
  await expect(name).toBeFocused();
});

test("explicit model inventory retry preserves the unsaved provider draft", async ({ page }) => {
  const api = await installProviderApi(page, { failFirstInventory: true });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Retryable text draft");
  await chooseOption(page.locator("#providerType"), "openrouter");
  await chooseOption(page.locator("#providerRole"), "text");
  await page.locator("#providerBaseUrl input").fill("https://draft.example.test/v1");
  await page.locator("#providerApiKey input").fill("synthetic-retry-secret");
  await page.locator("#providerAdvancedSettings").locator(":scope > summary").click();
  await page.locator("#providerContextTokens input").fill("100000");
  await page.locator("#providerOutputTokens input").fill("70000");

  await page.locator("#providerDefaultModel").click();
  await expect(page.locator("#providerModelPickerStatus")).toContainText("unavailable");
  await expect(page.locator("#providerName input")).toHaveValue("Retryable text draft");
  await expect(page.locator("#providerRole")).toHaveJSProperty("value", "text");
  await expect(page.locator("#providerBaseUrl input")).toHaveValue("https://draft.example.test/v1");
  await expect(page.locator("#providerApiKey input")).toHaveValue("synthetic-retry-secret");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("100000");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("70000");
  await expect(page.locator("#providerModelPickerStatus")).not.toContainText("synthetic-retry-secret");
  expect(api.writes).toHaveLength(0);

  await page.locator("#refreshProviderModelDialog").click();
  await expect(page.locator("#providerModelPickerStatus")).toContainText("1 model entry found");
  await expect(page.locator("#providerModelPickerList .provider-model-state")).toHaveText("Active");
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("100000");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("70000");
  await page.getByRole("button", { name: /Synthetic story model/ }).click();
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/discovered-story");
  // 70,000 does not fit the model's 65,536-token window. Half of the window stays for the prompt.
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("32768");
  expect(api.getInventoryCalls()).toBe(2);
  expect(requiredItem(api.discoveries, 1)).toMatchObject({ providerRole: "text", baseUrl: "https://draft.example.test/v1", apiKey: "synthetic-retry-secret" });
  expect(api.writes).toHaveLength(0);
});

test("role readiness uses explicit inventory checks and preserves independent provider setup", async ({ page }) => {
  const verifiedCapability = verifiedStoryCapability(now, "2026-10-04T12:00:00.000Z");
  const api = await installProviderApi(page, { providers: [providerFixture({ responseFormatCapability: verifiedCapability })], failFirstInventory: true });
  await page.clock.install({ time: new Date(now) });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  const text = page.locator('[data-provider-readiness="text"]');
  const image = page.locator('[data-provider-readiness="image"]');
  await expect(text).toHaveAttribute("data-readiness-state", "unavailable");
  await expect(text.locator("[data-readiness-inventory]")).toHaveText("unknown");
  await expect(image).toHaveAttribute("data-readiness-state", "not-configured");
  await expect(image.locator("[data-readiness-check]")).toBeHidden();
  expect(api.getInventoryCalls()).toBe(0);

  await text.getByRole("button", { name: "Check model inventory" }).click();
  await expect(text.locator("[data-readiness-inventory]")).toHaveText("unavailable");
  await text.getByRole("button", { name: "Check model inventory" }).click();
  await expect(text).toHaveAttribute("data-readiness-state", "ready");
  await expect(text.locator("[data-readiness-health]")).toHaveText("healthy");
  await expect(text.locator("[data-readiness-inventory]")).toHaveText("available");
  await expect(text.locator("[data-readiness-capability]")).toHaveText("Verified for current schema");
  expect(api.getInventoryCalls()).toBe(2);
  await captureEvidence(page, { path: "test-results/sdd-evidence/legacy-ui-2026-10-03/T23-provider-readiness.png", fullPage: true });
  expect(api.requests.filter(({ path, method }) => method === "GET" && path === `/api/v1/providers/${textProfileId}/models`)).toHaveLength(2);
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});
test("opening and saving a provider profile never probes story generation", async ({ page }) => {
  const api = await installProviderApi(page);
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await expect(page.locator("#providerDialog")).toBeVisible();
  expect(api.getInventoryCalls()).toBe(0);
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);

  await page.locator("#providerName input").fill("Edited without provider probing");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.getInventoryCalls()).toBe(0);
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});

test("a new profile gets a free name, and saving an image profile drops a text-only setting", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [
    providerFixture({ name: "Local LM Studio" }),
    providerFixture({ id: imageProfileId, name: "Image profile", providerRole: "image", providerType: "openai_compatible", configuration: { textResponseFormatPolicy: "auto" } })
  ] });
  await openNewProvider(page);
  await expect(page.locator("#providerName input")).toHaveValue("Local LM Studio 2");
  await page.keyboard.press("Escape");
  await expect(page.locator("#providerDialog")).toBeHidden();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).nth(1).click();
  await expect(page.locator("#providerName input")).toHaveValue("Image profile");
  await page.locator("#providerName input").fill("Renamed image profile");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  const { body } = requiredItem(api.writes, 0);
  expect(body.name).toBe("Renamed image profile");
  expect(body.configuration).not.toHaveProperty("textResponseFormatPolicy");
});

test("a wrong value in the closed Advanced part opens it instead of blocking the save in silence", async ({ page }) => {
  const api = await installProviderApi(page);
  await openNewProvider(page);
  const advanced = page.locator("#providerAdvancedSettings");
  const timeout = page.locator("#providerRequestTimeoutMinutes input");
  await advanced.locator(":scope > summary").click();
  await timeout.fill("99");
  await advanced.locator(":scope > summary").click();
  await expect(timeout).toBeHidden();
  await page.locator("#saveProvider").click();
  await expect(timeout).toBeFocused();
  expect(api.writes).toEqual([]);
  await timeout.fill("9");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({ requestTimeoutMs: 540_000 });
});

test("text profile setup succeeds while illustration provider is absent", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [] });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Text only profile");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await chooseOption(page.locator("#providerRole"), "text");
  await page.locator("#providerBaseUrl input").fill("https://text-only.example.test/v1");
  await page.locator("#providerApiKey input").fill("synthetic-text-only-secret");
  await selectDiscoveredModel(page, /Synthetic story model/);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({ providerRole: "text", baseUrl: "https://text-only.example.test/v1", apiKey: "synthetic-text-only-secret" });
  expect(api.providers.some(({ providerRole }) => providerRole === "image")).toBe(false);
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});

test("Model-mode Advanced structured settings are visible by keyboard and round-trip", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [providerFixture({ configuration: { textResponseFormatPolicy: "legacy" } })] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await captureEvidence(page, { path: "test-results/sdd-evidence/legacy-ui-2026-10-03/T23-provider-basic.png", fullPage: true });
  const advanced = page.locator("#providerAdvancedSettings");
  await expect(advanced).not.toHaveAttribute("open", "");
  const summary = advanced.locator(":scope > summary");
  await summary.focus();
  await summary.press("Enter");
  await expect(advanced).toHaveAttribute("open", "");
  await expect(advanced.locator("#providerResponseFormatPolicy")).toBeVisible();
  await expect(advanced.locator("#providerTextOverrideMode")).toBeVisible();
  await captureEvidence(page, { path: "test-results/sdd-evidence/legacy-ui-2026-10-03/T23-provider-advanced.png", fullPage: true });
  await page.locator("#providerContextTokens input").fill("57344");
  await page.locator("#providerOutputTokens input").fill("6144");
  await page.locator("#providerTemperature input").fill("0.55");
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "auto");
  await chooseOption(page.locator("#providerTextOverrideMode"), "explicit");
  await page.locator("#providerOverrideTemperature input").fill("0.27");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).method).toBe("PATCH");
  expect(requiredItem(api.writes, 0).body).toMatchObject({
    contextWindowTokens: 57344,
    maxOutputTokens: 6144,
    temperature: 0.55,
    configuration: {
      textResponseFormatPolicy: "auto",
      textExecutionOverrides: { parameters: { temperature: 0.27 } }
    }
  });
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await expect(page.locator("#providerAdvancedSettings")).not.toHaveAttribute("open", "");
  await page.locator("#providerAdvancedSettings").locator(":scope > summary").click();
  await expect(page.locator("#providerContextTokens input")).toHaveValue("57344");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("6144");
  await expect(page.locator("#providerTemperature input")).toHaveValue("0.55");
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "auto");
  await expect(page.locator("#providerOverrideTemperature input")).toHaveValue("0.27");
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});
test("a successful inventory listing without the selected model remains not ready", async ({ page }) => {
  const api = await installProviderApi(page, { inventoryModelIds: ["vendor/other-model"] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  const text = page.locator('[data-provider-readiness="text"]');
  await expect(text).toHaveAttribute("data-readiness-state", "unavailable");
  await text.getByRole("button", { name: "Check model inventory" }).click();
  await expect.poll(() => api.inventoryResponses.length).toBe(1);
  await expect(text.locator("[data-readiness-inventory]")).toHaveText("unlisted");
  await expect(text).toHaveAttribute("data-readiness-state", "unavailable");
  expect(api.inventoryResponses).toEqual([{ profileId: textProfileId, modelIds: ["vendor/other-model"] }]);
  expect(api.getInventoryCalls()).toBe(1);
});

test("stale inventory results cannot lock or overwrite readiness after the profile model changes", async ({ page }) => {
  const textProfile = providerFixture();
  const imageDefault = providerFixture({ id: imageProfileId, name: "Synthetic image default", providerRole: "image", baseUrl: "https://image-default.example.test/v1", defaultModel: "vendor/image-default", responseFormatCapability: undefined });
  const imageOther = providerFixture({ id: "33333333-3333-4333-8333-333333333333", name: "Synthetic other image", providerRole: "image", baseUrl: "https://image-other.example.test/v1", defaultModel: "vendor/image-other", isDefault: false, responseFormatCapability: undefined });
  const api = await installProviderApi(page, { providers: [textProfile, imageDefault, imageOther], failFirstListAfterWrite: true, holdFirstModelListResponse: true });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  const text = page.locator('[data-provider-readiness="text"]');
  const inventoryCheck = text.locator("[data-readiness-check]");
  await expect(inventoryCheck).toHaveCount(1);
  await inventoryCheck.click();
  await expect.poll(() => api.getModelListCalls()).toBe(1);
  await expect(text.locator("[data-readiness-inventory]")).toHaveText("checking");

  try {
    await openNewProvider(page);
    await page.locator("#providerName input").fill("Synthetic image added during inventory check");
    await chooseOption(page.locator("#providerType"), "openai_compatible");
    await chooseOption(page.locator("#providerRole"), "image");
    await page.locator("#providerBaseUrl input").fill("https://new-image.example.test/v1");
    await page.locator("#providerApiKey input").fill("synthetic-new-image-secret");
    await selectDiscoveredModel(page, /Synthetic image model/);
    await page.locator("#saveProvider").click();
    await expect.poll(() => api.writes.length).toBe(1);
    const retryProfiles = page.getByRole("button", { name: "Retry provider profiles" });
    await expect(retryProfiles).toBeVisible();

    const profileIndex = api.providers.findIndex(item => item.id === textProfileId);
    if (profileIndex < 0) throw new Error("Synthetic text profile is missing.");
    const currentTextProfile = requiredItem(api.providers, profileIndex);
    api.providers[profileIndex] = safeProviderProfileViewSchema.parse({
      ...currentTextProfile,
      defaultModel: "vendor/story-model-v2",
      textSelection: { kind: "model", modelId: "vendor/story-model-v2" }
    });
    await retryProfiles.click();
    await expect(page.locator("#providerProfileList")).toContainText("vendor/story-model-v2");

    await expect(inventoryCheck).toHaveText("Check model inventory");
    await expect(inventoryCheck).toHaveJSProperty("disabled", false);
    await inventoryCheck.click();
    await expect.poll(() => api.getModelListCalls()).toBe(2);
    await expect(text.locator("[data-readiness-inventory]")).toHaveText("available");
    await expect(text.locator("[data-readiness-capability]")).toHaveText("Does not match current model/schema");
    await expect(text).toHaveAttribute("data-readiness-state", "unavailable");

    api.releaseFirstModelListResponse();
    await expect.poll(() => api.completedInventoryResponses.length).toBe(2);
    await expect(text.locator("[data-readiness-inventory]")).toHaveText("available");
    await expect(text).toHaveAttribute("data-readiness-state", "unavailable");
    await expect(inventoryCheck).toHaveJSProperty("disabled", false);
    expect(api.inventoryResponses).toEqual([
      { profileId: textProfileId, modelIds: ["vendor/story-model"] },
      { profileId: textProfileId, modelIds: ["vendor/story-model-v2"] }
    ]);
  } finally {
    api.releaseFirstModelListResponse();
  }
});

test("unknown structured-output capability remains not ready", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [providerFixture({ responseFormatCapability: undefined })] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  const capability = page.locator("#providerResponseFormatCapability");
  await expect(capability).toContainText("unknown");
  await expect(capability).not.toContainText("ready");
  await expect(capability).not.toContainText("verified");
  expect(api.getInventoryCalls()).toBe(0);
});

test("expired schema capability stays not ready for a healthy text provider", async ({ page }) => {
  const expiredCapability = verifiedStoryCapability("2026-10-01T12:00:00.000Z", "2026-10-02T12:00:00.000Z");
  const provider = providerFixture({ responseFormatCapability: expiredCapability });
  expect(provider.healthStatus).toBe("healthy");
  const api = await installProviderApi(page, { providers: [provider] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  const capability = page.locator("#providerResponseFormatCapability");
  await expect(capability).not.toContainText("verified");
  await expect(capability).not.toContainText("ready");
  expect(api.getInventoryCalls()).toBe(0);
});
test("preset Advanced override edits are saved and Inherit clears the saved override", async ({ page }) => {
  const text = providerFixture({
    configuration: {
      textResponseFormatPolicy: "auto",
      textExecutionOverrides: { parameters: { temperature: 0.31, max_tokens: 1800 }, conservativeContextWindowTokens: 24000 }
    },
    textSelection: { kind: "openrouter_preset", slug: "nexus-story" },
    defaultModel: "@preset/nexus-story"
  });
  const api = await installProviderApi(page, { providers: [text] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  const advanced = page.locator("#providerAdvancedSettings");
  await advanced.locator(":scope > summary").click();
  const overrideMode = page.locator("#providerTextOverrideMode");
  await expect(overrideMode).toBeVisible();
  await chooseOption(overrideMode, "explicit");
  const temperature = page.locator("#providerOverrideTemperature input");
  await expect(temperature).toBeVisible();
  await expect(temperature).toHaveValue("0.31");
  // Each key press changes the draft, and 0.0 on the way to 0.05 has to stay as it is typed.
  await temperature.fill("");
  await temperature.pressSequentially("0.05");
  await expect(temperature).toHaveValue("0.05");
  await temperature.fill("0.47");
  const parameters = {TopP:"0.71", TopK:"8", FrequencyPenalty:"0.22", PresencePenalty:"0.33", RepetitionPenalty:"1.15", MinP:"0.1", TopA:"0.2", Seed:"28", MaxTokens:"1850", MaxCompletionTokens:"900", ContextTokens:"25000"};
  for (const [field, value] of Object.entries(parameters)) await page.locator(`#providerOverride${field} input`).fill(value);
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).method).toBe("PATCH");
  expect(requiredItem(api.writes, 0).body.configuration).toMatchObject({
    textResponseFormatPolicy: "auto",
    textExecutionOverrides: { parameters: { temperature: 0.47, top_p:0.71, top_k:8, frequency_penalty:0.22, presence_penalty:0.33, repetition_penalty:1.15, min_p:0.1, top_a:0.2, seed:28, max_tokens:1850, max_completion_tokens:900 }, conservativeContextWindowTokens: 25000 }
  });

  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await page.locator("#providerAdvancedSettings").locator(":scope > summary").click();
  await expect(page.locator("#providerOverrideTemperature input")).toHaveValue("0.47");
  await chooseOption(page.locator("#providerTextOverrideMode"), "inherit");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(requiredItem(api.writes, 1).method).toBe("PATCH");
  expect(requiredItem(api.writes, 1).body.configuration).toMatchObject({
    textResponseFormatPolicy: "auto",
    textExecutionOverrides: null
  });
  expect(requiredItem(api.providers, 0).configuration).not.toHaveProperty("textExecutionOverrides");
  expect(api.requests.some(({ path }) => /generations|\/turns(?:\/|$)/.test(path))).toBe(false);
});
test("provider tuning stays advanced and round-trips text and Sogni profile values", async ({ page }) => {
  const text = providerFixture({
    configuration: {
      textResponseFormatPolicy: "auto",
      textExecutionOverrides: { parameters: { temperature: 0.31, max_tokens: 1800 }, conservativeContextWindowTokens: 24000 }
    },
    textSelection: { kind: "openrouter_preset", slug: "nexus-story" },
    defaultModel: "@preset/nexus-story"
  });
  const sogni = providerFixture({ id: imageProfileId, name: "Sogni image profile", providerType: "sogni_sdk", providerRole: "image", baseUrl: "https://image.example.test/v1", defaultModel: "synthetic/image-model", isDefault: false, configuration: { defaultWidth: 1536, defaultHeight: 1024, defaultAspectRatio: "3:2", defaultImageCount: 2, defaultOutputFormat: "webp", defaultQuality: "high", generationTimeoutMs: 240000, network: "relaxed", tokenType: "spark", contentFilter: "enabled", defaultSizePreset: "landscape", defaultSteps: 32, defaultGuidance: 6.5, defaultSeed: 12345, defaultSampler: "dpmpp_2m", defaultScheduler: "karras", defaultPreviewCount: 3 } });
  const api = await installProviderApi(page, { providers: [text, sogni] });
  await page.goto(`${origin}/nexus/index.html#providers`);
  await expect(page.locator("#newProviderButton")).toBeVisible();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  const advanced = page.locator("#providerAdvancedSettings");
  await expect(page.locator("#providerName")).toBeVisible();
  await expect(page.locator("#providerRole")).toBeVisible();
  await expect(page.locator("#providerBaseUrl")).toBeVisible();
  await expect(page.locator("#providerApiKey")).toBeVisible();
  await expect(advanced).not.toHaveAttribute("open", "");
  await advanced.locator(":scope > summary").click();
  await expect(advanced.locator("#providerContextTokens")).toBeVisible();
  await expect(advanced.locator("#providerOutputTokens")).toBeVisible();
  await expect(advanced.locator("#providerTemperature")).toBeVisible();
  await expect(advanced.locator("#providerPresetDetail")).toBeVisible();
  await expect(advanced.locator("#providerTextOverrideMode")).toBeVisible();

  await page.locator("#providerContextTokens input").fill("49152");
  await page.locator("#providerOutputTokens input").fill("3072");
  await page.locator("#providerTemperature input").fill("0.45");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes, 0).body).toMatchObject({
    contextWindowTokens: 49152,
    maxOutputTokens: 3072,
    temperature: 0.45,
    textSelection: { kind: "openrouter_preset", slug: "nexus-story" },
    configuration: {
      textResponseFormatPolicy: "auto",
      textExecutionOverrides: { parameters: { temperature: 0.31, max_tokens: 1800 }, conservativeContextWindowTokens: 24000 }
    }
  });
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await page.locator("#providerAdvancedSettings").locator(":scope > summary").click();
  await expect(page.locator("#providerContextTokens input")).toHaveValue("49152");
  await expect(page.locator("#providerOutputTokens input")).toHaveValue("3072");
  await expect(page.locator("#providerTemperature input")).toHaveValue("0.45");
  await expect(page.locator("#providerContextTokens input")).toHaveValue("49152");
  await expect(page.locator("#cancelProviderEdit")).toBeVisible();
  await page.locator("#cancelProviderEdit").click();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).last().click();
  await expect(page.locator("#providerAdvancedSettings")).not.toHaveAttribute("open", "");
  await page.locator("#providerAdvancedSettings").locator(":scope > summary").click();
  await expect(page.locator("#providerRole")).toHaveJSProperty("value", "image");
  await expect(page.locator("#providerSogniWidth input")).toHaveValue("1536");
  await expect(page.locator("#providerSogniHeight input")).toHaveValue("1024");
  await expect(page.locator("#providerSogniImageCount")).toHaveJSProperty("value", "2");
  await expect(page.locator("#providerSogniQuality")).toHaveJSProperty("value", "high");
  await expect(page.locator("#providerSogniSteps input")).toHaveValue("32");
  await expect(page.locator("#providerSogniGuidance input")).toHaveValue("6.5");
  await expect(page.locator("#providerSogniNetwork")).toHaveJSProperty("value", "relaxed");
  await expect(page.locator("#providerSogniTokenType")).toHaveJSProperty("value", "spark");
  await expect(page.locator("#providerSogniSampler")).toHaveJSProperty("value", "dpmpp_2m");
  await expect(page.locator("#providerSogniScheduler")).toHaveJSProperty("value", "karras");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(requiredItem(api.writes, 1).body.configuration).toMatchObject(sogni.configuration);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).last().click();
  await expect(page.locator("#providerSogniWidth input")).toHaveValue("1536");
  await expect(page.locator("#providerSogniHeight input")).toHaveValue("1024");
  await expect(page.locator("#providerSogniAspectRatio input")).toHaveValue("3:2");
  await expect(page.locator("#providerSogniImageCount")).toHaveJSProperty("value", "2");
  await expect(page.locator("#providerSogniOutputFormat")).toHaveJSProperty("value", "webp");
  await expect(page.locator("#providerSogniQuality")).toHaveJSProperty("value", "high");
  await expect(page.locator("#providerSogniSteps input")).toHaveValue("32");
  await expect(page.locator("#providerSogniGuidance input")).toHaveValue("6.5");
  await expect(page.locator("#providerSogniSeed input")).toHaveValue("12345");
});

test("a committed profile remains saved when refreshing the provider list fails", async ({ page }) => {
  const api = await installProviderApi(page, { providers: [], failFirstListAfterWrite: true });
  await openNewProvider(page);
  await page.locator("#providerName input").fill("Committed before list failure");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await chooseOption(page.locator("#providerRole"), "text");
  await page.locator("#providerBaseUrl input").fill("https://committed.example.test/v1");
  await page.locator("#providerApiKey input").fill("synthetic-committed-secret");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  await expect(page.locator("#providerStatus")).toContainText("Committed before list failure was saved.");
  await expect(page.locator("#providerListStatus")).toContainText(/provider list could not be refreshed/i);
  await expect(page.locator("#providerStatus")).not.toContainText(/could not be saved/i);
  const committedMessage = await page.locator("#providerStatus").innerText();
  expect(committedMessage.match(/Committed before list failure was saved\./g)).toHaveLength(1);
  expect((await page.locator("#providerListStatus").innerText()).match(/The provider list could not be refreshed\./g)).toHaveLength(1);
  expect(api.writes).toHaveLength(1);
  expect(requiredItem(api.writes, 0).body.apiKey).toBe("synthetic-committed-secret");
  await page.getByRole("button", { name: "Retry provider profiles" }).click();
  await expect(page.locator("#providerProfileList")).toContainText("Committed before list failure");
  expect(api.writes).toHaveLength(1);
});

test("moving a saved credentialed profile requires a fresh key for that endpoint", async ({page}) => {
  const api = await installProviderApi(page, {providers:[providerFixture({hasApiKey:true})]});
  await page.goto(`${origin}/nexus/index.html#providers`);
  await page.locator("#providerProfileList").getByRole("button",{name:"Edit"}).click();
  await page.locator("#providerBaseUrl input").fill("https://moved.example.test/v1");
  await page.locator("#providerApiKey input").fill("   ");
  await page.locator("#saveProvider").click();
  await expect(page.locator("#providerEditorStatus")).toContainText("Enter a new API key");
  expect(api.writes).toHaveLength(0);
  await page.locator("#providerApiKey input").fill("replacement-fixture-credential");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(requiredItem(api.writes,0).body).toMatchObject({baseUrl:"https://moved.example.test/v1",apiKey:"replacement-fixture-credential"});
});

test("rotating a key preserves the selected model, configured limits and overrides while invalidating evidence", async ({page}) => {
  const configuration = {textResponseFormatPolicy:"auto" as const, textExecutionOverrides:{
    parameters:{temperature:0.34,top_p:0.73},conservativeContextWindowTokens:49000
  }};
  const profile = providerFixture({contextWindowTokens:49152,maxOutputTokens:6144,temperature:0.55,configuration});
  const api = await installProviderApi(page,{providers:[profile]});
  await page.goto(`${origin}/nexus/index.html#providers`);
  await page.locator("#providerProfileList").getByRole("button",{name:"Edit"}).click();
  await page.locator("#providerDefaultModel").click();
  await page.getByRole("button",{name:/Synthetic inventory model/}).click();
  await expect(page.locator("#providerContextTokens input")).toHaveValue("65536");
  await page.locator("#providerApiKey input").fill("rotated-fixture-key");
  await expect(page.locator("#providerDefaultModel input")).toHaveValue(profile.defaultModel);
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(page.locator("#providerContextTokens input")).toHaveValue("49152");
  await expect(page.locator("#providerContextTokens input")).not.toHaveAttribute("readonly","");
  await expect(page.locator("#providerResponseFormatCapability")).toContainText(/unknown/i);
  await page.locator("#saveProvider").click();
  await expect.poll(()=>api.writes.length).toBe(1);
  expect(requiredItem(api.writes,0).body).toMatchObject({
    baseUrl:profile.baseUrl,apiKey:"rotated-fixture-key",defaultModel:profile.defaultModel,contextWindowTokens:49152,
    maxOutputTokens:6144,temperature:0.55,configuration
  });
});
