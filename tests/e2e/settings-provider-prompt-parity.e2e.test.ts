import { expect, test, type Page } from "@playwright/test";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { chooseOption, tick } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

const base = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const legacy = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const folder = "test-results/review-assets/settings-panel";
const fixture = quietLeafApiPayloads();
const template = { ...PROMPT_TEMPLATE_CATALOG.story_system, effectiveSource: "shipped", effectiveContent: "Fixture instructions." };
const instructions = (page: Page) => page.getByRole("textbox", {name:"Instructions"});
const promptStatus = (page: Page) => page.locator(".prompt-editor-status");
async function selectCustomModel(page: Page, model: string) {
  await page.locator("#providerDefaultModel").click();
  await expect(page.locator("#providerModelFilter input")).toBeFocused();
  await page.locator("#providerCustomModel input").fill(model);
  await page.locator("#applyCustomProviderModel").click();
}

async function api(page: Page) {
  const requests: string[] = [];
  const writes: Record<string, unknown>[] = [];
  const rows: Record<string, unknown>[] = [];
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push(request.method() + " " + url.pathname + url.search);
    if (url.pathname === "/api/v1/session") return route.fulfill({json:fixture.session});
    if (url.pathname === "/api/v1/meta") return route.fulfill({json:{capabilities:{nativeTextExecutionPlans:true}}});
    if (url.pathname === "/api/v1/campaigns") return route.fulfill({json:fixture.campaigns});
    if (url.pathname === "/api/v1/providers" && request.method() === "POST") {
      const data = request.postDataJSON();
      writes.push(data);
      const {apiKey, ...safe} = data;
      rows.push({...safe,id:`11111111-1111-4111-8111-${String(rows.length+1).padStart(12,"0")}`,hasApiKey:!!apiKey,consecutiveFailures:0,healthStatus:"unknown",lastHealthCheckAt:null,lastHealthError:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
      return route.fulfill({json:rows.at(-1)});
    }
    const resource = url.pathname.match(/^\/api\/v1\/providers\/([a-f0-9-]+)(\/default)?$/u);
    if (resource && request.method() === "PUT" && resource[2]) {
      const selected = rows.find(row => row.id === resource[1])!;
      for (const row of rows.filter(row => row.providerRole === selected.providerRole)) row.isDefault = row === selected;
      return route.fulfill({status:204});
    }
    if (resource && request.method() === "PATCH" && !resource[2]) {
      const data = request.postDataJSON();
      writes.push(data);
      const {apiKey, ...safe} = data;
      const row = rows.find(row => row.id === resource[1])!;
      Object.assign(row, safe, {hasApiKey: Boolean(apiKey) || row.hasApiKey});
      return route.fulfill({json:row});
    }
    if (resource && request.method() === "DELETE") {
      rows.splice(rows.findIndex(row => row.id === resource[1]),1);
      return route.fulfill({status:204});
    }
    if (url.pathname === "/api/v1/providers") return route.fulfill({json:{providers:rows}});
    if (url.pathname === "/api/v1/prompt-library") return route.fulfill({json:{templates:[template]}});
    if (url.pathname === "/api/v1/prompt-library/preview") return route.fulfill({json:{sections:[{label:"System",role:"system",content:"<unsafe-preview>"}],estimatedTokens:5,unresolvedVariables:[]}});
    if (url.pathname === "/api/v1/prompt-library/overrides") { writes.push(request.postDataJSON()); return route.fulfill({json:{library:{templates:[template]}}}); }
    return route.fulfill({json:{}});
  });
  return {requests,writes};
}
for (const [width,label] of [[1440,"desktop"],[390,"mobile"]] as const) {
  test(`${label} user icon and independent provider roles`, async ({page}) => {
    const {requests,writes} = await api(page);
    await page.setViewportSize({width,height:900});
    if (label === "desktop") await page.emulateMedia({colorScheme:"dark"});
    await page.goto(base + "/app/settings?section=providers");
    await expect(page.getByRole("button",{name:"New provider profile"})).toBeVisible();
    expect(requests.some(path=>/models|presets|preview|settings\/instance/.test(path))).toBe(false);
    await expect(page.locator(".settings-content").getByText("On this device")).toHaveCount(0);
    await captureEvidence(page, {path:`${folder}/providers-${label}.png`,fullPage:true});
    await page.getByRole("button",{name:"Profile",exact:true}).click();
    await page.getByRole("menuitem",{name:"User Profile"}).click();
    const dialog = page.getByRole("dialog",{name:/User Profile/i});
    await expect(dialog.getByText("On this device",{exact:true})).toBeVisible();
    await captureEvidence(page, {path:`${folder}/user-profile-${label}.png`});
    await expect(dialog.getByRole("heading",{name:"Reading appearance",exact:true})).toBeVisible();
    await expect(dialog.getByRole("slider",{name:"Text size",exact:true})).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"New provider profile"}).click();
    await page.locator("#providerContextTokens").evaluate((input: HTMLInputElement) => { input.value = "8192"; });
    await chooseOption(page.locator("#providerType"), "sogni");
    await expect(page.locator("#providerBaseUrl input")).toHaveValue("https://api.sogni.ai");
    await chooseOption(page.locator("#providerType"), "sogni_sdk");
    await expect(page.locator("#providerRole")).toHaveJSProperty("value", "image");
    await captureEvidence(page, {path:`${folder}/provider-dialog-${label}.png`});
    await page.locator("#providerAdvancedSettings > summary").click();
    for (const id of ["Network","TokenType","ContentFilter","SizePreset","Steps","Guidance","Seed","Sampler","Scheduler","PreviewCount","ImageCount","Width","Height","AspectRatio","OutputFormat","Quality","PollIntervalSeconds","MaximumPollIntervalSeconds","GenerationTimeoutSeconds","MaximumAttempts","ModelDiscoveryEnabled"]) {
      await expect(page.locator("#providerSogni"+id)).toBeVisible();
    }
    await expect(page.locator("#providerSogniWorkerTypeNote")).toContainText("at a higher cost");
    await expect(page.locator("#providerContextTokens")).toBeHidden();
    await page.locator("#providerApiKey input").fill("local-fixture-key");
    await page.locator("#providerSogniSteps input").fill("14");
    await tick(page.locator("#providerIsDefault input"), true);
    await page.locator("#saveProvider").click();
    await expect.poll(()=>writes.length).toBe(1);
    expect(writes[0]).toMatchObject({providerType:"sogni_sdk",providerRole:"image",isDefault:true,baseUrl:"https://api.sogni.ai",
      configuration:{defaultSteps:14,contentFilter:"enabled",pollIntervalMs:2000,maximumPollIntervalMs:10000,generationTimeoutMs:600000}});
    // Limits typed for a text provider do not follow the form to an image provider.
    expect(String(writes[0]!.contextWindowTokens)).not.toBe("8192");
    await expect(page.locator("#providerDialog")).toBeHidden();
    await page.locator("#providerProfileList").getByRole("button",{name:"Edit",exact:true}).click();
    await expect(page.locator("#providerApiKey input")).toHaveValue("");
    await expect(page.locator("#providerRole")).toHaveJSProperty("disabled", true);
    expect(requests.some(path=>path.includes("/settings/instance"))).toBe(false);
  });
}
test("a campaign has prompts of its own, which are checked before they are sent and previewed on demand", async ({page}) => {
  const {requests,writes} = await api(page), foreign = "99999999-9999-4999-8999-999999999999", campaign = `/app/campaigns/${fixture.campaignId}/prompts`;
  await page.goto(`${base}/app/campaigns/${foreign}/prompts`);
  await expect(page.getByRole("heading",{name:"This campaign could not be loaded"})).toBeVisible();
  expect(requests.some(path=>path.includes(foreign))).toBe(false);
  await page.goto(`${base}/app/settings?section=prompts&campaignId=${fixture.campaignId}`);
  await expect(page).toHaveURL(base + campaign);
  await expect(instructions(page)).toHaveValue(template.effectiveContent);
  expect(requests.some(path=>path.includes("/preview"))).toBe(false);
  await page.getByRole("button",{name:"Preview sample request"}).click();
  const sample = page.getByRole("region",{name:"Sample request"});
  await expect(sample).toContainText("<unsafe-preview>");
  await expect(page.locator("unsafe-preview")).toHaveCount(0);
  await instructions(page).fill("{{unknown_variable}}");
  await page.getByRole("button",{name:"Save prompt"}).click();
  await expect(promptStatus(page)).toHaveText("Unknown prompt variables: {{unknown_variable}}.");
  expect(writes).toHaveLength(0);
  await instructions(page).fill("Campaign-scoped instructions.");
  await page.getByRole("button",{name:"Save prompt"}).click();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0]).toEqual({key:template.key,scope:"campaign",campaignId:fixture.campaignId,content:"Campaign-scoped instructions."});
  await captureEvidence(page, {path:`${folder}/prompts-campaign.png`,fullPage:true});
});
test("legacy bookmarks retain the section and campaign", async ({page}) => {
  await api(page);
  await page.goto(legacy+"/nexus/index.html#providers");
  await expect(page.getByRole("button",{name:"New provider profile"})).toBeVisible();
  await page.goto(legacy+"/nexus/index.html#prompt-library?campaignId="+fixture.campaignId);
  await expect(page).toHaveURL(new RegExp(`/app/campaigns/${fixture.campaignId}/prompts$`,"u"));
  await expect(instructions(page)).toHaveValue(template.effectiveContent);
});

test("keeps User Profile usable with blocked device storage and cancels the active owner's save", async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(window, "localStorage", {get() { throw new DOMException("blocked", "SecurityError"); }}));
  await api(page);
  let started = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => {release = resolve;});
  await page.route("**/api/v1/users/me/profile", async route => {
    started++;
    await held;
    await route.fulfill({json:{user:{...fixture.session.user, displayName:"Stale owner"}}}).catch(() => undefined);
  });
  await page.goto(base + "/app/settings?section=providers");
  await page.getByRole("button",{name:"Profile",exact:true}).click();
  await page.getByRole("menuitem",{name:"User Profile"}).click();
  const dialog = page.getByRole("dialog",{name:/User Profile/i});
  const name = dialog.getByRole("textbox",{name:"Display name",exact:true});
  await expect(name).toHaveValue("Fixture Reader");
  await name.fill("First reader edit");
  await expect.poll(() => started).toBe(1);
  await name.fill("Queued edit");
  await page.evaluate(() => window.dispatchEvent(new Event("app-identity-changed")));
  await expect(dialog).toHaveCount(0);
  release();
  await expect(page.getByText("Stale owner")).toHaveCount(0);
  expect(started).toBe(1);
});

test("enters, edits and clears model prices on an Anthropic profile", async ({page}) => {
  const {writes} = await api(page);
  await page.goto(base + "/app/settings?section=providers");
  await page.getByRole("button",{name:"New provider profile"}).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  const prices = page.locator("#providerModelPrices");
  await expect(prices).toBeHidden();
  await chooseOption(page.locator("#providerType"), "anthropic");
  await expect(prices).toBeVisible();
  await page.locator("#providerName input").fill("Anthropic fixture");
  await chooseOption(page.locator("#providerPromptCacheLifetime"), "5m");
  await page.locator("#providerTrackingConcurrency input").fill("2");
  await page.locator("#providerApiKey input").fill("local-fixture-key");
  await selectCustomModel(page, "fixture-model");
  await expect(page.locator("#providerModelDialog")).toBeHidden();
  // A new row starts with the default model.
  await page.getByRole("button",{name:"Add model price"}).click();
  await expect(prices.getByLabel("Model",{exact:true})).toHaveValue("fixture-model");
  // Test prices only, in US dollars per million tokens.
  await prices.getByLabel("Input per 1M tokens").fill("3");
  await prices.getByLabel("Output per 1M tokens").fill("15");
  await prices.getByLabel("Cache read per 1M tokens").fill("0.30");
  const shortWrite = prices.getByLabel("5m cache write per 1M tokens");
  const longWrite = prices.getByLabel("1h cache write per 1M tokens");
  await expect(shortWrite).toHaveValue("");
  await expect(longWrite).toHaveValue("");
  await expect(prices.getByLabel("Cache write per 1M tokens", {exact:true})).toHaveCount(0);
  await shortWrite.fill("3.75");
  await longWrite.fill("6");
  await captureEvidence(prices, {path:`${folder}/provider-model-prices.png`});
  await page.locator("#saveProvider").click();
  await expect.poll(()=>writes.length).toBe(1);
  expect((writes[0]!.configuration as Record<string, unknown>).modelPrices).toEqual({
    "fixture-model": {input:"0.000003",output:"0.000015",cacheRead:"0.0000003",cacheWrite5m:"0.00000375",cacheWrite1h:"0.000006"}
  });
  await expect(page.locator("#providerDialog")).toBeHidden();

  await page.locator("#providerProfileList").getByRole("button",{name:"Edit",exact:true}).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(prices.getByLabel("Cache read per 1M tokens")).toHaveValue("0.3");
  await expect(shortWrite).toHaveValue("3.75");
  await expect(longWrite).toHaveValue("6");
  await page.setViewportSize({width:390,height:900});
  await expect.poll(() => prices.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const row = prices.locator(".provider-model-price");
  await row.evaluate(el => el.scrollIntoView({block:"center"}));
  await captureEvidence(row, {path:`${folder}/provider-model-prices-mobile.png`});
  await prices.getByLabel("Output per 1M tokens").fill("16");
  await shortWrite.fill("");
  await page.locator("#saveProvider").click();
  await expect.poll(()=>writes.length).toBe(2);
  expect((writes[1]!.configuration as Record<string, unknown>).modelPrices).toEqual({
    "fixture-model": {input:"0.000003",output:"0.000016",cacheRead:"0.0000003",cacheWrite1h:"0.000006"}
  });
  expect(writes[1]!.configuration).toMatchObject({promptCacheLifetime:"5m",trackingConcurrency:2});
  await expect(page.locator("#providerDialog")).toBeHidden();

  await page.locator("#providerProfileList").getByRole("button",{name:"Edit",exact:true}).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(shortWrite).toHaveValue("");
  await expect(longWrite).toHaveValue("6");
  await prices.getByRole("button",{name:"Remove"}).click();
  await page.locator("#saveProvider").click();
  await expect.poll(()=>writes.length).toBe(3);
  expect(writes[2]!.configuration).not.toHaveProperty("modelPrices");
});

test("keeps Anthropic rates out of a new OpenAI profile when switching provider types", async ({page}) => {
  const {writes} = await api(page);
  await page.goto(base + "/app/settings?section=providers");
  await page.getByRole("button",{name:"New provider profile"}).click();
  const prices = page.locator("#providerModelPrices");
  const add = prices.getByRole("button",{name:"Add model price"});
  await page.locator("#providerAdvancedSettings > summary").click();
  await chooseOption(page.locator("#providerType"), "anthropic");
  await add.click();
  await prices.getByLabel("5m cache write per 1M tokens").fill("9");

  await chooseOption(page.locator("#providerType"), "openai");
  await expect(prices.getByLabel("5m cache write per 1M tokens")).toHaveCount(0);
  await page.locator("#providerName input").fill("OpenAI fixture");
  await selectCustomModel(page, "gpt-4o");
  await add.click();
  await prices.getByLabel("Input per 1M tokens").fill("1");
  await prices.getByLabel("Output per 1M tokens").fill("2");
  const write = prices.getByLabel("Cache write per 1M tokens", {exact:true});
  await expect(write).toHaveValue("");
  await write.fill("0");
  await page.locator("#saveProvider").click();
  await expect(page.locator("#providerDialog")).toBeHidden();
  expect((writes[0]!.configuration as Record<string, unknown>).modelPrices).toEqual({
    "gpt-4o": {input:"0.000001",output:"0.000002",cacheWrite:"0"}
  });
  await page.locator("#providerProfileList").getByRole("button",{name:"Edit",exact:true}).click();
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(write).toHaveValue("0");
});

test("changes the embedding default and deletes only the selected profile", async ({page}) => {
  const {requests,writes} = await api(page);
  await page.goto(base + "/app/settings?section=providers");
  for (const name of ["First embeddings","Second embeddings"]) {
    await page.getByRole("button",{name:"New provider profile"}).click();
    await chooseOption(page.locator("#providerType"), "openai_compatible");
    await chooseOption(page.locator("#providerRole"), "embedding");
    await page.locator("#providerName input").fill(name);
    await page.locator("#providerBaseUrl input").fill("https://synthetic.invalid/v1");
    await expect(page.locator("#providerEnabled input")).toBeChecked();
    await page.locator("#saveProvider").click();
    await expect(page.locator("#providerDialog")).toBeHidden();
  }
  expect(writes.map(body => body.providerRole)).toEqual(["embedding","embedding"]);
  const second = page.locator(".provider-profile").filter({hasText:"Second embeddings"});
  await second.getByRole("button",{name:"Make default"}).click();
  await expect(second).toContainText("My default");
  const first = page.locator(".provider-profile").filter({hasText:"First embeddings"});
  const question = page.getByRole("dialog",{name:"Delete provider profile?"});
  await first.getByRole("button",{name:"Delete"}).click();
  await expect(question).toContainText("“First embeddings” will be deleted.");
  await question.getByRole("button",{name:"Cancel"}).click();
  await expect(question).toHaveCount(0);
  await expect(first.getByRole("button",{name:"Delete"})).toBeFocused();
  expect(requests.some(path => path.startsWith("DELETE "))).toBe(false);
  await first.getByRole("button",{name:"Delete"}).click();
  await question.getByRole("button",{name:"Delete profile"}).click();
  await expect(first).toHaveCount(0);
  await expect(second).toBeVisible();
  expect(requests.some(path => path.startsWith("DELETE /api/v1/providers/"))).toBe(true);
  expect(requests.some(path => /discover|models|settings\/instance/.test(path))).toBe(false);
});

test("hydrates only the active account and filters cross-tab theme changes", async ({page}) => {
  const secondOwner = "22222222-2222-4222-8222-222222222222";
  const firstOwner = fixture.session.user.id;
  let second = false;
  await api(page);
  await page.emulateMedia({colorScheme:"light"});
  await page.addInitScript(() => localStorage.setItem("infinite-quest.theme","dark"));
  await page.route("**/api/v1/session", route => route.fulfill({json:{...fixture.session,user:{
    ...fixture.session.user, id:second ? secondOwner : firstOwner, systemKey:second ? null : "initial-owner"
  }}}));
  await page.goto(base + "/app/settings?section=providers");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme","dark");
  second = true;
  await page.evaluate(() => window.dispatchEvent(new Event("app-identity-changed")));
  await expect(html).toHaveAttribute("data-theme","light");
  await page.reload();
  await expect(page.getByRole("button",{name:"New provider profile"})).toBeVisible();
  await page.evaluate(({firstOwner, secondOwner}) => {
    localStorage.setItem(`infinite-quest.user.${secondOwner}.infinite-quest.theme`,"dark");
    window.dispatchEvent(new StorageEvent("storage",{key:`infinite-quest.user.${firstOwner}.infinite-quest.theme`}));
  }, {firstOwner,secondOwner});
  await expect(html).toHaveAttribute("data-theme","light");
  await page.evaluate(id => window.dispatchEvent(new StorageEvent("storage",{key:`infinite-quest.user.${id}.infinite-quest.theme`})),secondOwner);
  await expect(html).toHaveAttribute("data-theme","dark");
});

test("Manifest model prices distinguish listed zero from unknown", async ({ page }) => {
  await api(page);
  await page.route("**/api/v1/providers/discover-models", route => route.fulfill({ json: { models: [
    { id: "auto", displayName: "auto" },
    { id: "vendor/model", displayName: "vendor/model", manifest: { inputUsdPerMillion: "0.1", outputUsdPerMillion: "0.4", features: ["stream", "tools"] } },
    { id: "vendor/partial", displayName: "vendor/partial", manifest: { inputUsdPerMillion: "0" } }
  ] } }));
  await page.goto(base + "/app/settings?section=providers");
  await page.locator("#newProviderButton").click();
  await chooseOption(page.locator("#providerType"), "manifest");
  await page.locator("#providerBaseUrl input").fill("https://gateway.invalid/v1");
  await page.locator("#providerDefaultModel").click();
  const entry = (name: string) => page.locator("#providerModelPickerList .provider-model-choice").filter({ has: page.getByText(name, { exact: true }) });
  const model = entry("vendor/model");
  await expect(model).toContainText("$0.10 / 1M input · $0.40 / 1M output");
  await expect(model).toContainText("stream, tools");
  await expect(entry("vendor/partial")).toContainText("$0.00 / 1M input · output price unknown");
  await expect(entry("auto")).not.toContainText("$");
  await captureEvidence(page, { path: folder + "/manifest-pricing.png" });
  await model.click();
  await expect(page.locator("#providerDefaultModel input")).toHaveValue("vendor/model");
});

for (const theme of ["light", "dark"] as const) test(`changing provider destinations clears credentials and previously discovered models, and says why, in the ${theme} theme`, async ({page}) => {
  await page.emulateMedia({colorScheme:theme});
  await api(page);
  const discoveries: Record<string, unknown>[] = [];
  await page.route("**/api/v1/providers/discover-models", async route => {
    discoveries.push(route.request().postDataJSON());
    const model = "Fixture model " + discoveries.length;
    await route.fulfill({json:{models:[{id:model,displayName:model,loaded:true,contextLength:32000}]}});
  });
  await page.goto(base + "/app/settings?section=providers");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.locator("#newProviderButton").click();
  const key = page.locator("#providerApiKey input"), address = page.locator("#providerBaseUrl input"), notice = page.locator("#providerApiKeyNotice");
  // Without a typed key there is nothing to explain.
  await address.fill("https://first-fixture.invalid/v1");
  await expect(notice).toBeHidden();
  await chooseOption(page.locator("#providerType"), "openrouter");
  await page.locator("#providerApiKey input").fill("first-synthetic-key");
  await page.locator("#providerDefaultModel").click();
  await page.getByRole("button",{name:/Fixture model 1/}).click();
  await expect(notice).toBeHidden();
  await address.fill("https://new-fixture.invalid");
  // The first letter removes the key. The message stays while the rest of the address is typed.
  await address.press("End");
  await address.pressSequentially("/v1");
  await expect(key).toHaveValue("");
  await expect(notice).toHaveText("The API key was removed because the provider changed. A key goes only to the provider that you entered it for. Enter the key for this one.");
  const [below, above] = [await notice.boundingBox(), await key.boundingBox()];
  expect(below!.y - (above!.y + above!.height)).toBeLessThan(24);
  await page.locator("#providerDefaultModel").click();
  await expect(page.getByRole("button",{name:/Fixture model 2/})).toBeVisible();
  await expect(page.getByRole("button",{name:/Fixture model 1/})).toHaveCount(0);
  expect(discoveries[1]).toMatchObject({baseUrl:"https://new-fixture.invalid/v1"});
  expect(discoveries[1]).not.toHaveProperty("apiKey");
  await page.getByRole("button",{name:/Fixture model 2/}).click();
  await page.locator("#providerApiKey input").fill("another-synthetic-key");
  await expect(notice).toBeHidden();
  await chooseOption(page.locator("#providerType"), "sogni");
  await expect(page.locator("#providerApiKey input")).toHaveValue("");
  await page.locator("#providerDefaultModel").click();
  await expect(page.getByRole("button",{name:/Fixture model 3/})).toBeVisible();
  expect(discoveries[2]).toMatchObject({providerRole:"image", providerType:"sogni"});
  expect(discoveries[2]).not.toHaveProperty("apiKey");
  await page.getByRole("button",{name:/Fixture model 3/}).click();
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await chooseOption(page.locator("#providerRole"), "text");
  await page.locator("#providerApiKey input").fill("fixture-only-text-key");
  await chooseOption(page.locator("#providerRole"), "embedding");
  await expect(page.locator("#providerApiKey input")).toHaveValue("");
  await page.locator("#providerDefaultModel").click();
  await expect(page.getByRole("button",{name:/Fixture model 4/})).toBeVisible();
  expect(discoveries[3]?.providerRole).toBe("embedding");
  expect(discoveries[3]).not.toHaveProperty("apiKey");
});
test("an Auxiliary model has the settings of a text model and says what it does", async ({page}) => {
  const {writes} = await api(page);
  const discoveries: Record<string, unknown>[] = [];
  await page.route("**/api/v1/providers/discover-models", route => { discoveries.push(route.request().postDataJSON()); return route.fulfill({json:{models:[]}}); });
  await page.goto(base + "/app/settings?section=providers");
  await expect(page.locator("[data-provider-readiness]")).toHaveCount(3);
  await page.locator("#newProviderButton").click();
  const note = page.locator("#providerRoleNote");
  await chooseOption(page.locator("#providerType"), "openai_compatible");
  await chooseOption(page.locator("#providerRole"), "auxiliary");
  await expect(note).toContainText("Flesh out for story characters, Suggest characters for a scene, Write picture prompts, Generate and refine a world character, Organize with AI, Suggest a cast, Character tracking, and Choices and picture prompt of a Storyteller turn.");
  await expect(note).toContainText("all campaigns, also those with a story model of their own");
  await expect(note).toContainText("does all of it when no Auxiliary model is set");
  await page.locator("#providerAdvancedSettings > summary").click();
  await expect(page.locator("#providerResponseFormatPolicy")).toBeVisible();
  await expect(page.locator("#providerChatOverrides")).toBeVisible();
  // It tracks characters by default, so it can have a limit of its own.
  await expect(page.locator("#providerTrackingConcurrency")).toBeVisible();
  await expect(page.locator("#providerImageSettings")).toBeHidden();
  await captureEvidence(page, {path:`${folder}/auxiliary-provider.png`});
  await page.locator("#providerName input").fill("Fixture auxiliary");
  await page.locator("#providerBaseUrl input").fill("http://models.fixture.invalid:8080/v1");
  await selectCustomModel(page, "fixture-small-model");
  expect(discoveries[0]).toMatchObject({providerRole:"auxiliary"});
  await page.locator("#saveProvider").click();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0]).toMatchObject({providerType:"openai_compatible",providerRole:"auxiliary",defaultModel:"fixture-small-model"});
  expect(writes[0]!.configuration).toMatchObject({textResponseFormatPolicy:expect.any(String),chatCompletions:expect.any(Object)});
  expect(writes[0]!.configuration).not.toHaveProperty("trackingConcurrency");
  await expect(page.locator("#providerProfileList")).toContainText("Auxiliary model · ");
  await expect(page.locator("#providerProfileList")).toContainText("Default (only profile)");
  // Deleting it changes where the text of some campaigns goes, so the question says so.
  const question = page.getByRole("dialog",{name:"Delete provider profile?"}), remove = page.locator(".provider-profile").filter({hasText:"Fixture auxiliary"}).getByRole("button",{name:"Delete"});
  await remove.click();
  await expect(question).toContainText("“Fixture auxiliary” will be deleted. Campaigns that chose this profile change to Story model, so their text does not go to another Auxiliary model.");
  await captureEvidence(page, {path:`${folder}/auxiliary-provider-delete.png`});
  await question.getByRole("button",{name:"Cancel"}).click();
  await expect(question).toHaveCount(0);
  // Without a story model, only the story model is missing.
  await expect(page.locator('[data-provider-readiness="text"] [data-readiness-state]')).toHaveText("Not configured");
  // Types that only write text keep the choice.
  await page.locator("#newProviderButton").click();
  await chooseOption(page.locator("#providerRole"), "auxiliary");
  for (const type of ["anthropic", "openai", "openrouter", "manifest", "lmstudio"]) {
    await chooseOption(page.locator("#providerType"), type);
    await expect(page.locator("#providerRole")).toHaveJSProperty("value", "auxiliary");
    await expect(note).toContainText("The Auxiliary model does supporting work");
    await expect(page.locator("#providerModelPrices")).toHaveJSProperty("hidden", type !== "anthropic" && type !== "openai");
  }
});
for (const [width,label] of [[1280,"desktop"],[390,"phone"]] as const) {
  test(`an image profile on ${label} says why it has no models, and keeps the picture size`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await api(page);
    let reached = false;
    await page.route("**/api/v1/providers/discover-models", route => reached
      ? route.fulfill({json:{models:[{id:"FLUX.2-klein-4B-4bit",displayName:"FLUX.2-klein-4B-4bit",loaded:true,contextLength:0},{id:"Krea-3-Turbo-8bit",displayName:"Krea-3-Turbo-8bit",loaded:false,contextLength:0}]}})
      : route.fulfill({status:502,json:{error:"ProviderModelInventoryError",code:"provider_address_not_allowed",message:"Server text",correlationId:"fixture",details:{}}}));
    await page.goto(base + "/app/settings?section=providers");
    await page.locator("#newProviderButton").click();
    const note = page.locator("#providerRoleNote"), settings = page.locator("#providerImageSettings");
    await chooseOption(page.locator("#providerType"), "openai");
    await expect(note).toContainText("For pictures from OpenAI, choose OpenAI-compatible");
    await expect(settings).toBeHidden();
    await chooseOption(page.locator("#providerType"), "openai_compatible");
    await chooseOption(page.locator("#providerRole"), "image");
    await expect(settings).toBeVisible();
    await page.locator("#providerName input").fill("Pictures");
    await page.locator("#providerBaseUrl input").fill("http://pictures.fixture.invalid:8080/v1");
    await page.locator("#providerDefaultModel").click();
    const status = page.locator("#providerModelPickerStatus");
    await expect(status).toContainText("PROVIDER_NETWORK_ALLOWLIST");
    await captureEvidence(page, {path:`${folder}/image-models-unavailable-${label}.png`});
    reached = true;
    await page.locator("#refreshProviderModelDialog").click();
    await expect(status).toContainText("2 model entries found.");
    await expect(page.getByRole("button",{name:/FLUX.2-klein-4B-4bit.*\bActive/})).toBeVisible();
    await expect(page.locator("#providerModelPickerList")).not.toContainText("context");
    await page.getByRole("button",{name:/Krea-3-Turbo-8bit/}).click();

    const size = page.locator('#providerImageSize wa-select'), wide = page.getByLabel("Width in pixels"), high = page.getByLabel("Height in pixels");
    await expect(wide).toBeHidden();
    await chooseOption(size, "custom");
    await wide.fill("832");
    await high.fill("1216");
    await chooseOption(page.locator("#providerImageFormat"), "webp");
    await settings.scrollIntoViewIfNeeded();
    expect(await page.locator("#providerDialog").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
    await captureEvidence(page, {path:`${folder}/image-provider-${label}.png`});
    await page.locator("#saveProvider").click();
    await expect.poll(()=>writes.length).toBe(1);
    expect(writes[0]).toMatchObject({providerRole:"image",defaultModel:"Krea-3-Turbo-8bit",configuration:{defaultWidth:832,defaultHeight:1216,defaultOutputFormat:"webp"}});
    expect(writes[0]!.configuration).not.toHaveProperty("defaultQuality");

    await page.locator("#providerProfileList").getByRole("button",{name:/Edit/}).click();
    await expect(wide).toHaveValue("832");
    await expect(high).toHaveValue("1216");
    await selectCustomModel(page, "gpt-image-1");
    await page.locator("#saveProvider").click();
    await expect(settings).toContainText("gpt-image-1 makes pictures of 1024x1024, 1536x1024 or 1024x1536 only.");
    expect(writes).toHaveLength(1);
    await chooseOption(size, "auto");
    await expect(settings).not.toContainText("makes pictures of");
    await page.locator("#saveProvider").click();
    await expect.poll(()=>writes.length).toBe(2);
    expect(writes[1]!.configuration).toMatchObject({defaultSizePreset:"auto",defaultOutputFormat:"webp"});
    expect(writes[1]!.configuration).not.toHaveProperty("defaultWidth");
  });
}
test("prompt search and a delayed save keep the newer draft", async ({page}) => {
  await api(page);
  let release!: () => void;
  const held = new Promise<void>(resolve => {release = resolve;});
  let started = false;
  await page.route("**/api/v1/prompt-library/overrides", async route => {
    started = true;
    await held;
    await route.fulfill({json:{library:{templates:[{...template,effectiveContent:"Saved version"}]}}});
  });
  await page.goto(base + "/app/settings?section=prompts");
  const content = instructions(page);
  await expect(content).toHaveValue(template.effectiveContent);
  await content.fill("Saved version");
  await page.getByRole("searchbox",{name:"Find a prompt"}).fill("nothing like this");
  await expect(page.getByText("No prompt fits this search.")).toBeVisible();
  await page.getByRole("searchbox",{name:"Find a prompt"}).fill("Story");
  await expect(page.getByRole("navigation",{name:"Prompts"}).getByRole("link")).toHaveCount(1);
  await expect(content).toHaveValue("Saved version");
  await page.getByRole("button",{name:"Save prompt"}).click();
  await expect.poll(()=>started).toBe(true);
  await content.fill("Newer draft");
  release();
  await expect(promptStatus(page)).toHaveText("Prompt saved. You have further unsaved changes.");
  await expect(content).toHaveValue("Newer draft");
  await page.getByRole("button",{name:"Discard edits"}).click();
  await expect(content).toHaveValue("Saved version");
});
test("old prompt links without a campaign lead to the campaigns", async ({page}) => {
  const {requests,writes} = await api(page);
  for (const invalid of ["","bad-id"]) {
    await page.goto(base + "/app/settings?section=prompts&campaignId="+invalid);
    await expect(page).toHaveURL(base + "/app/campaigns");
    await expect(page.getByRole("button",{name:"Save prompt"})).toHaveCount(0);
  }
  expect(requests.some(path=>path.includes("prompt-library"))).toBe(false);
  expect(writes).toHaveLength(0);
});
test("stalled optional identity at the app entry still opens Home", async ({page}) => {
  await api(page);
  let release!: () => void;
  const held = new Promise<void>(resolve => {release=resolve;});
  await page.route("**/api/v1/session", async route => {await held; await route.fulfill({json:fixture.session}).catch(()=>undefined);});
  try {
    await page.goto(base + "/app/");
    await expect(page.getByRole("heading",{name:"Home",exact:true})).toBeVisible({timeout:5000});
  } finally { release(); }
  await expect(page).toHaveURL(/\/app\/?$/);
});
test("a delayed reset keeps what was typed in the meantime", async ({page}) => {
  await api(page);
  const override = {...template, effectiveSource: "application", effectiveContent: "Saved override."};
  const other = {...PROMPT_TEMPLATE_CATALOG.story_recovery_schema, effectiveSource: "shipped", effectiveContent: "Other prompt."};
  await page.route("**/api/v1/prompt-library", route => route.fulfill({json:{templates:[override, other]}}));
  let release!: () => void;
  const held = new Promise<void>(resolve => {release = resolve;});
  let started = false;
  await page.route("**/api/v1/prompt-library/overrides", async route => {
    started = true;
    await held;
    await route.fulfill({json:{library:{templates:[template, other]}}});
  });
  await page.goto(base + "/app/settings?section=prompts");
  const content = instructions(page), save = page.getByRole("button", {name:"Save prompt"}), restore = page.getByRole("button", {name:"Restore shipped default"}), question = page.locator("dialog.confirm-action");
  await expect(content).toHaveValue(override.effectiveContent);
  await restore.click();
  await question.getByRole("button", {name:"Restore",exact:true}).click();
  try {
    await expect.poll(() => started).toBe(true);
    await content.fill("Keep this newer draft.");
    await expect(save).toBeDisabled();
    await expect(page.getByRole("button", {name:"Reset all campaigns to my default"})).toBeDisabled();
  } finally { release(); }
  await expect(save).toBeEnabled();
  await expect(content).toHaveValue("Keep this newer draft.");
  // Another prompt is opened only after the question about the unsaved text.
  const link = page.locator(`[data-prompt-key="${other.key}"]`);
  await link.click();
  await captureEvidence(page, {path:`${folder}/retained-prompt-draft.png`});
  await question.getByRole("button", {name:"Cancel",exact:true}).click();
  await expect(content).toHaveValue("Keep this newer draft.");
  await link.click();
  await question.getByRole("button", {name:/^Discard/}).click();
  await expect(content).toHaveValue(other.effectiveContent);
  await page.locator(`[data-prompt-key="${template.key}"]`).click();
  await expect(content).toHaveValue(template.effectiveContent);
  await expect(restore).toBeDisabled();
});
