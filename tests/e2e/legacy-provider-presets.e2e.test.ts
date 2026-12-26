import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY } from "../../packages/contracts/src/provider-profile-view.js";
import { TEXT_PROVIDER_TYPES } from "../../packages/contracts/src/text-provider-capabilities.js";
import { chooseOption } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const settingsUrl = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/settings?section=providers`;
const screenshots = process.env.PLAYWRIGHT_LEGACY_PROVIDER_PRESET_SCREENSHOT_DIR ?? "test-results/sdd-evidence/2026-09-21-native-preset-audit-fixes/task-4-5-screenshots";

type Provider = Record<string, unknown> & {
  id: string;
  name: string;
  providerType: string;
  providerRole: string;
  defaultModel: string;
  configuration: Record<string, unknown>;
};

const now = new Date().toISOString();

function providerFixture(): Provider {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "OpenRouter text",
    providerType: "openrouter",
    providerRole: "text",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "vendor/direct-model",
    textSelection: { kind: "model", modelId: "vendor/direct-model" },
    contextWindowTokens: 32768,
    maxOutputTokens: 4096,
    temperature: 0.8,
    requestTimeoutMs: 300000,
    configuration: {},
    enabled: true,
    isDefault: true,
    healthStatus: "healthy",
    consecutiveFailures: 0,
    lastHealthCheckAt: null,
    lastHealthError: null,
    hasApiKey: true,
    createdAt: now,
    updatedAt: now
  };
}

async function installSettingsApi(page: Page, { nativeSupport = true, metadataGate = null as Promise<void> | null, initialProvider = providerFixture() } = {}) {
  const provider = initialProvider;
  const providers = [provider];
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/meta") {
      if (metadataGate) await metadataGate;
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ application: { version: "test" }, capabilities: nativeSupport ? { nativeTextExecutionPlans: true } : {} }) });
    }
    if (url.pathname.endsWith("/models") || url.pathname.endsWith("/discover-models")) return route.fulfill({json: {models: []}});
    if (url.pathname === "/api/v1/providers" && request.method() === "GET") {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ providers }) });
    }
    if (url.pathname === "/api/v1/providers" && request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push(structuredClone(body));
      const created = { ...providerFixture(), ...body, id: `44444444-4444-4444-8444-${String(providers.length).padStart(12, "0")}`, hasApiKey: Boolean(body.apiKey), createdAt: now, updatedAt: now } as Provider;
      if (created.configuration.textExecutionOverrides === null) delete created.configuration.textExecutionOverrides;
      providers.push(created);
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(created) });
    }
    if (url.pathname === `/api/v1/providers/${provider.id}/presets`) {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ presets: [{ slug: "nexus-story", name: "Nexus Story", status: "active", designatedVersionId: "version-1", updatedAt: now }, { slug: "alternate-story", name: "Alternate Story", status: "active", designatedVersionId: "version-2", updatedAt: now }], totalCount: 2, offset: 0, nextOffset: null }) });
    }
    if (url.pathname === `/api/v1/providers/${provider.id}/presets/nexus-story`) {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ slug: "nexus-story", name: "Nexus Story", versionId: "version-1", version: 3, standardPrompt: "Write with restrained tension.", candidateModelIds: ["vendor/primary", "vendor/fallback"], providerPolicy: { order: ["openai", "anthropic"], allow_fallbacks: true }, excludedProviderSlugs: [], parameters: { temperature: 0.55, max_tokens: 2400 }, limits: { configuredMaxTokens: 2400, configuredMaxCompletionTokens: 1800, effectiveMaxOutputTokens: 1600, contextWindowTokens: { status: "unknown", value: null } }, responseFormat: { mode: "json_schema", assurance: "trusted_preset" } }) });
    }
    if (url.pathname === `/api/v1/providers/${provider.id}/presets/alternate-story`) {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ slug: "alternate-story", name: "Alternate Story", versionId: "version-2", version: 1, standardPrompt: "Alternate prompt.", candidateModelIds: ["vendor/alternate"], providerPolicy: {}, excludedProviderSlugs: [], parameters: {}, limits: { configuredMaxTokens: null, configuredMaxCompletionTokens: null, effectiveMaxOutputTokens: null, contextWindowTokens: { status: "unknown", value: null } }, responseFormat: { mode: "json_schema", assurance: "trusted_preset" } }) });
    }
    if (url.pathname === `/api/v1/providers/${provider.id}` && request.method() === "PATCH") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push(structuredClone(body));
      Object.assign(provider, body, { updatedAt: new Date(Date.now() + 1000).toISOString() });
      if (provider.configuration.textExecutionOverrides === null) delete provider.configuration.textExecutionOverrides;
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(provider) });
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({}) });
  });
  return { provider, providers, writes };
}

async function openProviderAdvancedSettings(page: Page) {
  const advanced = page.locator("#providerAdvancedSettings");
  await advanced.locator(":scope > summary").click();
  await expect(advanced).toHaveAttribute("open", "");
}

for (const nativeSupport of [false, true]) {
  test(`OpenAI shows V2 admission ${nativeSupport ? "enabled" : "disabled"} and preserves the chosen policy`, async ({ page }) => {
    const api = await installSettingsApi(page, { nativeSupport, initialProvider: {
      ...providerFixture(), name: "OpenAI", providerType: "openai", baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-test", textSelection: { kind: "model", modelId: "gpt-test" },
      configuration: { textResponseFormatPolicy: "required" }
    } });
    await page.goto(settingsUrl);
    const edit = page.locator("#providerProfileList").getByRole("button", { name: "Edit" });
    await edit.click();
    const notice = page.locator("#providerTextSelectionSupport");
    await expect(notice).toContainText(nativeSupport ? "V2 admission is enabled" : "V2 admission is disabled");
    await expect(notice).toContainText(nativeSupport ? "verification records" : "NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true");
    if (!nativeSupport) await expect(notice).toContainText("choose Legacy JSON");
    await captureEvidence(page.locator("#providerDialog"), { path: `${screenshots}/openai-admission-${nativeSupport ? "enabled" : "disabled"}.png` });
    await openProviderAdvancedSettings(page);
    const policy = page.locator("#providerResponseFormatPolicy");
    await expect(policy).toHaveJSProperty("value", "required");
    if (!nativeSupport) {
      await chooseOption(page.getByLabel("Structured output"), "legacy");
      await expect(notice).toContainText("Legacy JSON is selected");
      await expect(notice).not.toContainText("blocked");
    }
    await page.locator("#saveProvider").click();
    await expect(page.locator("#providerDialog")).toBeHidden();
    expect(api.writes[0]).toMatchObject({ configuration: { textResponseFormatPolicy: nativeSupport ? "required" : "legacy" } });
    await edit.click();
    await openProviderAdvancedSettings(page);
    await expect(policy).toHaveJSProperty("value", nativeSupport ? "required" : "legacy");
  });
}

test("Anthropic uses the same V2 guidance and OpenAI-compatible keeps its existing policy", async ({ page }) => {
  await installSettingsApi(page, { nativeSupport: false });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(settingsUrl);
  await page.getByRole("button", { name: "New provider profile" }).click();
  await chooseOption(page.locator("#providerType"), "anthropic");
  const notice = page.locator("#providerTextSelectionSupport");
  await expect(notice).toContainText("V2 admission is disabled");
  expect(await notice.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await captureEvidence(notice, { path: `${screenshots}/anthropic-admission-mobile.png` });
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await expect(page.locator("#providerTextSelectionSupport")).toBeHidden();
});

test("Manifest suggests the cloud URL for new profiles and preserves a saved gateway", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1080 });
  const gateway = "http://10.20.30.40:2099/v1";
  const api = await installSettingsApi(page, { initialProvider: {
    ...providerFixture(), name: "Manifest gateway", providerType: "manifest", baseUrl: gateway,
    defaultModel: "auto", textSelection: { kind: "model", modelId: "auto" }
  } });
  await page.goto(settingsUrl);
  const baseUrl = page.locator("#providerBaseUrl input");
  const dialog = page.locator("#providerDialog");
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await expect(baseUrl).toHaveValue(gateway);
  await captureEvidence(dialog.getByRole("group", { name: "Connection Settings" }), { path: `${screenshots}/manifest-self-hosted.png` });
  await page.locator("#saveProvider").click();
  await expect(dialog).toBeHidden();
  expect(api.writes[0]).toMatchObject({ baseUrl: gateway });

  await page.getByRole("button", { name: "New provider profile" }).click();
  await page.locator("#providerName input").fill("Manifest Cloud");
  await chooseOption(page.locator("#providerType"), "manifest");
  await expect(baseUrl).toHaveValue("https://app.manifest.build/v1");
  expect(await baseUrl.evaluate(input => input.scrollWidth <= input.clientWidth)).toBe(true);
  await captureEvidence(dialog.getByRole("group", { name: "Connection Settings" }), { path: `${screenshots}/manifest-cloud.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await baseUrl.evaluate(input => input.scrollWidth <= input.clientWidth)).toBe(true);
  await captureEvidence(dialog.getByRole("group", { name: "Connection Settings" }), { path: `${screenshots}/manifest-cloud-mobile.png` });
});

test("LM Studio exposes and persists its structured output policy", async ({ page }) => {
  const api = await installSettingsApi(page, { initialProvider: {
    ...providerFixture(), name: "Local LM Studio", providerType: "lmstudio",
    baseUrl: "http://host.docker.internal:1234", defaultModel: "local-model",
    textSelection: { kind: "model", modelId: "local-model" },
    configuration: { textResponseFormatPolicy: "required" }
  } });
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await openProviderAdvancedSettings(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "required");
  await expect(page.locator("#providerResponseFormatPolicyNote")).toContainText("Chat Completions");
  await captureEvidence(page.locator("#providerResponseFormatPolicy"), { path: `${screenshots}/settings-lmstudio-structured-output.png` });
  await chooseOption(page.getByLabel("Structured output"), "legacy");
  await page.locator("#saveProvider").click();
  await expect.poll(() => api.provider.configuration.textResponseFormatPolicy).toBe("legacy");
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await openProviderAdvancedSettings(page);
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "legacy");
});

test("provider settings save and reopen a trusted native preset through the typed API contract", async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400 && path !== "/vendor/photoswipe/photoswipe.css") runtimeErrors.push(`${response.status()} ${path}`);
  });
  const api = await installSettingsApi(page);
  await page.goto(settingsUrl);
  await page.waitForTimeout(500);
  expect(runtimeErrors).toEqual([]);
  await expect(page.locator("#providerProfileList")).toContainText("OpenRouter text");
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await openProviderAdvancedSettings(page);

  await expect(page.getByRole("radio", { name: "Model", exact: true })).toBeChecked();
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "required");
  await expect(page.locator("#providerResponseFormatPolicyNote")).toContainText("No choice is saved for this older profile.");
  await captureEvidence(page.locator("#providerResponseFormatPolicy"), { path: `${screenshots}/settings-structured-output-older-profile.png` });
  await chooseOption(page.locator("#providerResponseFormatPolicy"), "legacy");
  await expect(page.locator("#providerResponseFormatPolicyNote")).toContainText("needs no further setup");

  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "nexus-story");
  await expect(page.getByText("Standard prompt", { exact: true })).toBeVisible();
  await expect(page.getByText("Write with restrained tension.", { exact: true })).toBeVisible();
  await expect(page.getByText("Structured Outputs · Trusted preset", { exact: true })).toBeVisible();
  await page.getByRole("radio", { name: "Preset", exact: true }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("radio", { name: "Model", exact: true })).toBeChecked();
  await expect(page.locator("#providerDialog")).toBeVisible();
  await expect(page.locator("dialog.confirm-action")).toHaveCount(0);
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/direct-model");
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "legacy");
  await expect(page.locator("#providerResponseFormatPolicyNote")).toContainText("needs no further setup");
  await page.locator("#providerDefaultModel").click();
  await expect(page.locator("#providerModelPickerStatus")).toContainText("No compatible text models were listed. You can enter a custom model ID.");
  await page.locator("#providerCustomModel input").fill("vendor/custom-model");
  await page.getByRole("button", { name: "Use custom ID" }).click();
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/custom-model");
  // Another model keeps the choice made for the last one.
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "legacy");
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await expect(page.getByRole("radio", { name: "Preset", exact: true })).toBeChecked();
  await expect(page.locator("#providerModelSelectionField")).toBeHidden();
  await expect(page.locator("#providerPresetSelect")).toHaveJSProperty("value", "nexus-story");
  await expect(page.locator("#providerPresetPrompt")).toHaveText("Write with restrained tension.");
  await expect(page.locator("#providerPresetVersion")).toHaveText("3 · version-1");
  await expect(page.locator("#providerPresetLimits")).toContainText("Configured max_tokens: 2,400");
  await expect(page.locator("#providerPresetLimits")).toContainText("configured max_completion_tokens: 1,800");
  await expect(page.locator("#providerPresetLimits")).toContainText("effective max output: 1,600");
  await chooseOption(page.locator("#providerTextOverrideMode"), "explicit");
  await page.locator("#providerOverrideTemperature input").fill("0.31");
  await page.locator("#providerOverrideMaxTokens input").fill("1800");
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "alternate-story");
  await expect(page.locator("#providerTextOverrideMode")).toHaveJSProperty("value", "inherit");
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "nexus-story");
  await chooseOption(page.locator("#providerTextOverrideMode"), "explicit");
  await page.locator("#providerOverrideTemperature input").fill("0.31");
  await page.locator("#providerOverrideMaxTokens input").fill("1800");
  await captureEvidence(page.locator("#providerPresetDetail"), { path: `${screenshots}/settings-desktop-preset-detail.png` });
  await captureEvidence(page.locator("#providerTextOverrides"), { path: `${screenshots}/settings-desktop-overrides-explicit.png` });

  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({
    defaultModel: "@preset/nexus-story",
    textSelection: { kind: "openrouter_preset", slug: "nexus-story" },
    configuration: { textResponseFormatPolicy: "required", textExecutionOverrides: { parameters: { temperature: 0.31, max_tokens: 1800 } } }
  });

  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await openProviderAdvancedSettings(page);
  await expect(page.getByRole("radio", { name: "Preset", exact: true })).toBeChecked();
  await expect(page.locator("#providerModelSelectionField")).toBeHidden();
  await expect(page.locator("#providerPresetSelect")).toHaveJSProperty("value", "nexus-story");
  await page.locator("#refreshProviderPresets").click();
  await expect(page.locator("#providerPresetPrompt")).toHaveText("Write with restrained tension.");
  await expect(page.locator("#providerTextOverrideMode")).toHaveJSProperty("value", "preserve");
  await expect(page.locator("#providerOverrideTemperature input")).toHaveValue("0.31");
  await chooseOption(page.locator("#providerTextOverrideMode"), "inherit");
  await expect(page.locator("#providerTextOverrideFields")).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await captureEvidence(page.locator("#providerPresetDetail"), { path: `${screenshots}/settings-mobile-preset-detail.png` });
  await captureEvidence(page.locator("#providerTextOverrides"), { path: `${screenshots}/settings-mobile-inherit.png` });
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(2);
  expect(api.writes[1]).toMatchObject({ configuration: { textResponseFormatPolicy: "required", textExecutionOverrides: null } });

  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("#providerDialog")).toBeVisible();
  await page.locator("#providerDialog").evaluate((dialog: HTMLDialogElement) => {
    const bounds = dialog.getBoundingClientRect();
    dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: bounds.left - 2, clientY: bounds.top - 2 }));
  });
  await expect(page.locator("#providerDialog")).toBeHidden();
});

test("a new OpenRouter text profile starts in Model mode with Legacy JSON and saves a typed custom ID", async ({ page }) => {
  const api = await installSettingsApi(page);
  await page.goto(settingsUrl);
  await page.getByRole("button", { name: "New provider profile" }).click();
  await page.locator("#providerName input").fill("New OpenRouter");
  await chooseOption(page.locator("#providerType"), "openrouter");
  await expect(page.getByRole("radio", { name: "Model", exact: true })).toBeChecked();
  await expect(page.locator("#providerResponseFormatPolicy")).toHaveJSProperty("value", "legacy");
  await page.locator("#providerDefaultModel").click();
  await expect(page.locator("#providerModelPickerStatus")).toContainText("No compatible text models were listed. You can enter a custom model ID.");
  await page.locator("#providerCustomModel input").fill("vendor/new-custom");
  await page.getByRole("button", { name: "Use custom ID" }).click();
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/new-custom");
  expect(api.writes).toHaveLength(0);
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({
    providerType: "openrouter",
    providerRole: "text",
    defaultModel: "vendor/new-custom",
    textSelection: { kind: "model", modelId: "vendor/new-custom" },
    configuration: { textResponseFormatPolicy: "legacy" }
  });
});

for (const nativeSupport of [false, true]) {
  test(`every new text profile starts with the choice that needs no setup, V2 admission ${nativeSupport ? "enabled" : "disabled"}`, async ({ page }) => {
    const api = await installSettingsApi(page, { nativeSupport });
    await page.setViewportSize({ width: 1280, height: 1080 });
    await page.goto(settingsUrl);
    const policy = page.locator("#providerResponseFormatPolicy");
    const note = page.locator("#providerResponseFormatPolicyNote");
    for (const [index, providerType] of TEXT_PROVIDER_TYPES.entries()) {
      await page.getByRole("button", { name: "New provider profile" }).click();
      await page.locator("#providerName input").fill(`New ${providerType}`);
      await chooseOption(page.locator("#providerType"), providerType);
      await page.locator("#providerBaseUrl input").fill("https://provider.example.test/v1");
      await page.locator("#providerDefaultModel").click();
      await page.locator("#providerCustomModel input").fill("vendor/first-model");
      await page.getByRole("button", { name: "Use custom ID" }).click();
      const advanced = page.locator("#providerAdvancedSettings");
      if (await advanced.getAttribute("open") === null) await openProviderAdvancedSettings(page);
      await expect(policy).toHaveJSProperty("value", "legacy");
      await expect(note).toContainText("Legacy JSON needs no further setup.");
      await captureEvidence(advanced, { path: `${screenshots}/new-${providerType}-${nativeSupport ? "native" : "default"}.png` });
      await chooseOption(policy, "required");
      await expect(note).toContainText("Text requests are refused until this server has verification records for the model.");
      await captureEvidence(advanced, { path: `${screenshots}/new-${providerType}-${nativeSupport ? "native" : "default"}-required.png` });
      await chooseOption(policy, "legacy");
      await page.locator("#saveProvider").click();
      await expect(page.locator("#providerDialog")).toBeHidden();
      expect(api.writes[index]).toMatchObject({ providerType, defaultModel: "vendor/first-model", configuration: { textResponseFormatPolicy: "legacy" } });
    }
  });
}

test("settings retain unavailable saved presets and explain an older server", async ({ page }) => {
  const api = await installSettingsApi(page);
  Object.assign(api.provider, {
    defaultModel: "@preset/retired-story",
    textSelection: { kind: "openrouter_preset", slug: "retired-story" }
  });
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("radio", { name: "Preset", exact: true })).toBeChecked();
  await expect(page.locator("#providerPresetSelect")).toHaveJSProperty("value", "retired-story");
  await page.locator("#refreshProviderPresets").click();
  await expect(page.locator("#providerPresetStatus")).toContainText("Saved preset retired-story is unavailable");
  await expect(page.locator('#providerPresetSelect wa-option[value="retired-story"]')).toContainText("unavailable");
  await expect(page.locator("#providerModelSelectionField")).toBeHidden();
  expect(api.writes).toHaveLength(0);

  await page.unrouteAll({ behavior: "wait" });
  const downlevel = await installSettingsApi(page, { nativeSupport: false });
  Object.assign(downlevel.provider, {
    defaultModel: "@preset/retired-story",
    textSelection: { kind: "openrouter_preset", slug: "retired-story" }
  });
  await page.reload();
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("#providerTextSelectionMode")).toBeHidden();
  await expect(page.locator("#providerTextSelectionSupport")).toBeVisible();
  await expect(page.locator("#providerTextSelectionSupport")).toContainText("does not advertise native text execution plans");
  await expect(page.locator("#providerModelSelectionField")).toBeHidden();
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => downlevel.writes.length).toBe(1);
  expect(downlevel.writes[0]).toMatchObject({ defaultModel: "@preset/retired-story" });
  expect(downlevel.writes[0]).not.toHaveProperty("textSelection");
});

test("settings preserve a saved preset while native capability metadata is still loading", async ({ page }) => {
  let releaseMetadata!: () => void;
  const metadataGate = new Promise<void>((resolve) => { releaseMetadata = resolve; });
  const api = await installSettingsApi(page, { metadataGate });
  Object.assign(api.provider, { defaultModel: "@preset/loading-story", textSelection: { kind: "openrouter_preset", slug: "loading-story" } });
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("#providerTextSelectionSupport")).toContainText("Checking whether");
  await expect(page.locator("#providerModelSelectionField")).toBeHidden();
  await page.locator("#providerForm").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({ defaultModel: "@preset/loading-story" });
  expect(api.writes[0]).not.toHaveProperty("textSelection");
  releaseMetadata();
});

test("settings show bounded preset field diagnostics without remote private text", async ({ page }) => {
  const api = await installSettingsApi(page);
  await page.route(`**/api/v1/providers/${api.provider.id}/presets/nexus-story`, (route) => route.fulfill({
    status: 422, contentType: "application/json",
    body: JSON.stringify({ error: "Unprocessable Entity", correlationId: "fixture", code: "preset_config_unsupported", details: { code: "preset_config_unsupported", field: "stop" },
      message: "PRIVATE_REMOTE_CANARY" })
  }));
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await openProviderAdvancedSettings(page);
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "nexus-story");
  await expect(page.locator("#providerPresetPrompt")).toContainText("preset_config_unsupported: stop");
  await expect(page.locator("#providerPresetDetail")).not.toContainText("PRIVATE_REMOTE_CANARY");
  await captureEvidence(page.locator("#providerPresetDetail"), { path: `${screenshots}/settings-desktop-unsupported-preset-diagnostic.png` });
  expect(api.writes).toHaveLength(0);
});

test("stale preset list and detail completions cannot replace newer credential or profile state", async ({ page }) => {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const signals: AbortSignal[] = [];
    Object.assign(window, { __presetRequestSignals: signals });
    window.fetch = (input, init) => {
      if (String(input).includes("/presets")) signals.push(init?.signal as AbortSignal);
      return originalFetch(input, init);
    };
  });
  const api = await installSettingsApi(page);
  const second = { ...providerFixture(), id: "33333333-3333-4333-8333-333333333333", name: "Second OpenRouter" };
  api.providers.push(second);
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
  const listPattern = `**/api/v1/providers/${api.provider.id}/presets?*`;
  const delayedList = async (route: import("@playwright/test").Route) => {
    await listGate;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ presets: [{ slug: "stale-list", name: "Stale", status: "active", designatedVersionId: "old", updatedAt: now }], totalCount: 1, offset: 0, nextOffset: null }) });
  };
  await page.route(listPattern, delayedList);
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).first().click();
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await expect(page.locator("#providerPresetStatus")).toContainText("Loading OpenRouter presets");
  await page.getByRole("radio", { name: "Model", exact: true }).check();
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __presetRequestSignals: AbortSignal[] }).__presetRequestSignals[0]?.aborted)).toBe(true);
  releaseList();
  await page.unroute(listPattern, delayedList);
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await expect(page.locator("#providerPresetSelect")).toContainText("Nexus Story");
  await expect(page.locator("#providerPresetSelect")).not.toContainText("Stale");
  let releaseDetail!: () => void;
  const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
  const detailPattern = `**/api/v1/providers/${api.provider.id}/presets/nexus-story`;
  const delayedDetail = async (route: import("@playwright/test").Route) => {
    await detailGate;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "fixture_error", message: "private upstream detail" }) });
  };
  await page.route(detailPattern, delayedDetail);
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "nexus-story");
  await expect(page.locator("#providerPresetPrompt")).toContainText("Loading preset details");
  await page.locator("#providerDialog").evaluate((dialog: HTMLDialogElement) => dialog.close());
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __presetRequestSignals: AbortSignal[] }).__presetRequestSignals.at(-1)?.aborted)).toBe(true);
  await page.locator("#providerProfileList .provider-profile").filter({ hasText: "Second OpenRouter" }).getByRole("button", { name: "Edit" }).click();
  await expect(page.locator("#providerName input")).toHaveValue("Second OpenRouter");
  await expect(page.getByRole("radio", { name: "Model", exact: true })).toBeChecked();
  releaseDetail();
  await page.waitForTimeout(50);
  await expect(page.locator("#providerName input")).toHaveValue("Second OpenRouter");
  await expect(page.getByRole("radio", { name: "Model", exact: true })).toBeChecked();
  await expect(page.locator("#providerPresetDetail")).toBeHidden();
});

test("settings abort list and detail requests when endpoint or credential authority changes", async ({ page }) => {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const signals: AbortSignal[] = [];
    Object.assign(window, { __authoritySignals: signals });
    window.fetch = (input, init) => {
      if (String(input).includes("/presets")) signals.push(init?.signal as AbortSignal);
      return originalFetch(input, init);
    };
  });
  const api = await installSettingsApi(page);
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
  const listPattern = `**/api/v1/providers/${api.provider.id}/presets?*`;
  const delayedList = async (route: import("@playwright/test").Route) => {
    await listGate;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ presets: [], totalCount: 0, offset: 0, nextOffset: null }) });
  };
  await page.route(listPattern, delayedList);
  await page.goto(settingsUrl);
  await page.locator("#providerProfileList").getByRole("button", { name: "Edit" }).click();
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await expect(page.locator("#providerPresetStatus")).toContainText("Loading OpenRouter presets");
  await page.locator("#providerBaseUrl input").fill("https://changed.example.test/api/v1");
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __authoritySignals: AbortSignal[] }).__authoritySignals[0]?.aborted)).toBe(true);
  releaseList();
  await page.unroute(listPattern, delayedList);
  await page.locator("#providerBaseUrl input").fill(api.provider.baseUrl as string);
  await page.getByRole("radio", { name: "Model", exact: true }).check();
  await page.getByRole("radio", { name: "Preset", exact: true }).check();
  await expect(page.locator("#providerPresetSelect")).toContainText("Nexus Story");
  let releaseDetail!: () => void;
  const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
  const detailPattern = `**/api/v1/providers/${api.provider.id}/presets/nexus-story`;
  const delayedDetail = async (route: import("@playwright/test").Route) => {
    await detailGate;
    await route.fulfill({ contentType: "application/json", body: "{}" });
  };
  await page.route(detailPattern, delayedDetail);
  await chooseOption(page.getByRole("combobox", { name: "Preset", exact: true }), "nexus-story");
  await expect(page.locator("#providerPresetPrompt")).toContainText("Loading preset details");
  await page.locator("#providerApiKey input").fill("new-candidate-secret");
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __authoritySignals: AbortSignal[] }).__authoritySignals.at(-1)?.aborted)).toBe(true);
  releaseDetail();
  await expect(page.locator("#providerPresetPrompt")).not.toContainText("private");
});

test("Story uses the saved profile and exposes no per-turn Model or Preset controls", async ({ page }) => {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    const signals: AbortSignal[] = [];
    Object.assign(window, { __storyPresetSignals: signals });
    window.fetch = (input, init) => {
      if (String(input).includes("/presets")) signals.push(init?.signal as AbortSignal);
      return originalFetch(input, init);
    };
  });
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  const fixture = quietLeafApiPayloads({ turnControlStyle: "flexible_action" });
  const provider = providerFixture();
  provider.configuration = { textResponseFormatPolicy: "auto" };
  const writes: Record<string, unknown>[] = [];
  const jobId = "22222222-2222-4222-8222-222222222222";
  let exactCapability = false;
  let delayPresetList = false;
  let releasePresetList!: () => void;
  const presetListGate = new Promise<void>((resolve) => { releasePresetList = resolve; });
  let delayPresetDetail = false;
  let unsupportedPresetDetail = false;
  let releasePresetDetail!: () => void;
  const presetDetailGate = new Promise<void>((resolve) => { releasePresetDetail = resolve; });
  await page.addInitScript(() => Object.defineProperty(window, "EventSource", { configurable: true, value: undefined }));
  await page.route("**/vendor/photoswipe/photoswipe.css", (route) => route.fulfill({ contentType: "text/css", body: "" }));
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const send = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/api/v1/session") return send(fixture.session);
    if (path === "/api/v1/meta") return send({ application: { name: "Infinite Quest Nexus", version: "test", commit: null, builtAt: null }, capabilities: { systemArchive: false, nativeTextExecutionPlans: true } });
    if (path === "/api/v1/providers") return send({ providers: [provider] });
    if (path === `/api/v1/providers/${provider.id}/presets`) {
      if (delayPresetList) {
        await presetListGate;
        return send({ error: "stale discovery failure" }, 503);
      }
      return send({ presets: [{ slug: "nexus-story", name: "Nexus Story", status: "active", designatedVersionId: "version-1", updatedAt: now }], totalCount: 1, offset: 0, nextOffset: null });
    }
    if (path === `/api/v1/providers/${provider.id}/presets/nexus-story`) {
      if (delayPresetDetail) await presetDetailGate;
      if (unsupportedPresetDetail) return send({ code: "preset_config_unsupported", details: { code: "preset_config_unsupported", field: "stop" }, message: "PRIVATE_REMOTE_CANARY" }, 422);
      return send({ slug: "nexus-story", name: "Nexus Story", versionId: "version-1", version: 3, standardPrompt: "Write with restrained tension.", candidateModelIds: ["vendor/primary"], providerPolicy: {}, excludedProviderSlugs: [], parameters: {}, limits: { configuredMaxTokens: 2400, configuredMaxCompletionTokens: 1800, effectiveMaxOutputTokens: 1600, contextWindowTokens: { status: "unknown", value: null } }, responseFormat: { mode: "json_schema", assurance: "trusted_preset" } });
    }
    if (path === `/api/v1/providers/${provider.id}/models`) return send({ models: [{ id: "vendor/direct-model", displayName: "Direct model", loaded: true, instanceId: "vendor/direct-model", contextLength: 32768, responseFormatCapability: { version: 1, model: "vendor/direct-model", expectedRegistryDigest: "fixture-digest", advertisedAt: now, operations: [{ operation: "story", streaming: false, status: "verified", reason: "available", schemaVersion: exactCapability ? CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY.schemaVersion : "story-v1", schemaHash: exactCapability ? CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY.schemaHash : "a".repeat(64), verifiedAt: now, expiresAt: new Date(Date.now() + 60_000).toISOString() }] } }] });
    if (path === `/api/v1/campaigns/${fixture.campaignId}/sync-status`) return send({ ...fixture.syncStatus, campaign: { ...fixture.syncStatus.campaign, textProviderProfileId: provider.id }, pendingGeneration: null, generationRecovery: null });
    if (path === `/api/v1/campaigns/${fixture.campaignId}/turns`) return send(fixture.turns);
    if (path === `/api/v1/campaigns/${fixture.campaignId}/state`) return send(fixture.runtimeState);
    if (path === `/api/v1/campaigns/${fixture.campaignId}/story-memory`) return send({ level: "off", reviewMode: "off", availableLevels: ["off"] });
    if (path === `/api/v1/campaigns/${fixture.campaignId}/illustration-config`) return send(fixture.illustrationConfig);
    if (path === `/api/v1/campaigns/${fixture.campaignId}/illustration-segments`) return send(fixture.illustrationSegments);
    if (path === `/api/v1/campaigns/${fixture.campaignId}/image-jobs`) return send({ jobs: [] });
    if (path === `/api/v1/campaigns/${fixture.campaignId}/generations` && request.method() === "POST") {
      writes.push(request.postDataJSON() as Record<string, unknown>);
      return send({ id: jobId, status: "queued", duplicate: false, operationKind: "append", replacementTurnId: null }, 202);
    }
    if (path === `/api/v1/generation-jobs/${jobId}`) {
      const selection = writes.at(-1)?.textSelection as { kind?: string; slug?: string; modelId?: string } | undefined;
      const preset = selection?.kind === "openrouter_preset";
      return send({ id: jobId, campaignId: fixture.campaignId, expectedTurnNumber: 2, action: "Continue.", requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "explicit", operationKind: "append", replacementTurnId: null, status: "recoverable", attempts: 1, resultTurnId: null, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", createdAt: now, updatedAt: now, partialNarration: null, responseFormat: { version: 2, savedPolicy: preset ? "required" : "auto", effectiveMode: "json_schema", schemaVersion: CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY.schemaVersion, schemaHash: CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY.schemaHash, operation: "story", streaming: false, preflight: "selected", preflightDiagnostic: null, diagnosticCode: null, requestedSelection: selection || null, assurance: preset ? "trusted_preset" : "verified_model", actualServedIdentity: preset ? { status: "known", model: "served-preset-model", providerRoute: null } : { status: "unknown", model: null, providerRoute: null } } });
    }
    if (path === `/api/v1/generation-jobs/${jobId}/discard` && request.method() === "POST") return send({ id: jobId, status: "discarded", duplicate: false, operationKind: "append", replacementTurnId: null }, 202);
    return send({});
  });
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`**/story/${fixture.campaignId}`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${origin}/story/${fixture.campaignId}`);
  await page.waitForTimeout(500);
  expect(runtimeErrors).toEqual([]);
  await expect(page.locator("#storyTitle")).toHaveText(fixture.syncStatus.campaign.title);
  await expect(page.locator("#turnTextSelectionPanel")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Text selection" })).toHaveCount(0);
  await page.locator("#freeAction").fill("Use the saved profile selection.");
  await page.locator("#btnTakeAction").click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).not.toHaveProperty("model");
  expect(writes[0]).not.toHaveProperty("textSelection");
  expect(writes[0]).not.toHaveProperty("textExecutionOverrides");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator("#turnTextSelectionPanel")).toHaveCount(0);
  expect(runtimeErrors).toEqual([]);
});
