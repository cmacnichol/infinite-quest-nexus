import { expect, test, type Page } from "@playwright/test";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { chooseOption } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

const base = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const fixture = quietLeafApiPayloads();
const a = fixture.campaignId;
const b = "22222222-2222-4222-8222-222222222222";
const foreign = "99999999-9999-4999-8999-999999999999";
const rows = [fixture.campaigns.campaigns[0]!, {...fixture.campaigns.campaigns[0]!, id:b, title:"Second story"}];
const level = {level:"standard", reviewMode:"off", availableLevels:["off","standard","max"]};
const config = {enabled:false, providerProfileId:null, model:"fixture", batchSize:16, documentPrefix:null, queryPrefix:null, retrievalImplementation:"legacy_hybrid", retrievalShadowEnabled:false};
const profileRow = {baseUrl:"https://fixture.invalid",providerType:"openai_compatible",defaultModel:"fixture",contextWindowTokens:32000,maxOutputTokens:2048,temperature:1,requestTimeoutMs:30000,configuration:{},enabled:true,isDefault:true,healthStatus:"unknown",consecutiveFailures:0,lastHealthCheckAt:null,lastHealthError:null,hasApiKey:false,createdAt:"2026-11-01T00:00:00.000Z",updatedAt:"2026-11-01T00:00:00.000Z"};
async function setup(page: Page) {
  const writes: {path:string; body:Record<string, unknown>}[] = [];
  const reads: string[] = [];
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1","");
    if (route.request().method() !== "GET") {
      const body = route.request().postDataJSON();
      writes.push({path,body});
      return route.fulfill({json:path.endsWith("/story-memory") ? {...level,level:body.level} : {...body}});
    }
    reads.push(path);
    const data = path === "/session" ? fixture.session : path === "/campaigns" ? {campaigns:rows} :
      path === "/providers" ? {providers:[]} : path.endsWith("/state") ? {revision:4} :
      path.endsWith("/illustration-config") ? {...fixture.illustrationConfig,artStyle:path.includes(b)?"B watercolor":"A ink"} :
      path.endsWith("/story-memory") ? level : path.endsWith("/embedding-config") ? config : {};
    return route.fulfill({json:data});
  });
  return {writes,reads};
}
function url(id:string, back?:string) {
  return base+"/app/settings?"+new URLSearchParams({section:"campaign",campaignId:id,...(back?{returnTo:back}:{})});
}
test("requires an owned campaign and rejects external returns", async ({page}) => {
  const {writes,reads} = await setup(page);
  for(const id of ["","bad",foreign]) {
    await page.goto(url(id,"//untrusted.invalid"));
    await expect(page.getByRole("combobox",{name:"Campaign",exact:true})).toHaveValue("");
    await expect(page.getByRole("button",{name:"Save story behavior"})).toHaveCount(0);
    await expect(page.getByRole("link",{name:"Return to Story"})).toHaveCount(0);
  }
  expect(reads.some(path=>path.includes(foreign))).toBe(false);
  expect(writes).toEqual([]);
});
for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`campaign settings parity at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page);
    await page.goto(url(a,"/app/story/"+a+"?turn=2"));
    await expect(page.getByRole("link",{name:"Return to Story"})).toHaveAttribute("href","/app/story/"+a+"?turn=2");
    await expect(page.getByLabel("Response length")).toBeVisible();
    await expect(page.getByRole("combobox",{name:"Memory level",exact:true}).locator('option[value=enhanced]')).toHaveJSProperty('disabled',true);
    await page.getByLabel("Response length").selectOption("brief");
    await page.getByRole("button",{name:"Save story behavior"}).click();
    await expect.poll(()=>writes.length).toBe(1);
    expect(writes[0]).toEqual({path:"/campaigns/"+a,body:{storyLengthProfile:"brief"}});
    await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("A ink");
    await expect(page.getByLabel("Production implementation")).toBeVisible();
    await expect(page.getByRole("link",{name:"Characters",exact:true}).last()).toBeVisible();
    await expect(page.locator('button[data-action="rebuild-images"],#narration-correction-form,input[name=displayName]')).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await captureEvidence(page, {path:`test-results/review-assets/settings-panel/campaign-${size}.png`,fullPage:true});
  });
}
for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`Settings › Campaign saves Character tracking and matching at once at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page);
    let tracking: Record<string, unknown> = {setting:null,effective:"track_and_use",limitedBy:null};
    let matching: Record<string, unknown> = {setting:null,effective:"confident_v3",limitedBy:null};
    await page.route("**/campaigns/"+a+"/cast/workspace-status", route => route.fulfill({json:{revision:0,boundary:{turnNumber:0,timelineRevision:0},
      capabilities:{editing:true,discovery:true,autoMatch:true,backfill:false,context:false},contextDisabledReason:null,
      counts:{identities:0,details:0,conflicts:0},tracking:null,characterTracking:tracking,characterMatching:matching}}));
    await page.route("**/campaigns/"+a+"/cast/non-character-rules", route => route.fulfill({json:{rules:["the crowd"]}}));
    await page.goto(url(a)+"#characters");
    const section = page.locator("section#characters");
    await expect(section.getByRole("heading",{name:"Character tracking and matching",exact:true})).toBeInViewport();
    const select = section.getByRole("combobox",{name:"Character tracking",exact:true});
    // A choice that cannot be made again is named by the placeholder.
    await expect(select).toHaveAttribute("placeholder", "Installation default");
    const list = section.locator('wa-select[label="Character tracking"]');
    await expect(list.locator("wa-option:not([disabled])")).toHaveText(["Off","Track characters","Track and use in story"]);
    await expect(section).toContainText("Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.");
    await expect(section).toContainText("Character tracking: Installation default (Track and use in story).");
    await expect(page.locator("#story form")).toBeVisible();
    await expect(page.locator("#story form")).not.toContainText("Character tracking");
    await expect(section.getByRole("listitem")).toContainText("the crowd");
    for (const control of [list.locator('[part~="combobox"]'),section.getByRole("radio",{name:"Always ask",exact:true}),section.getByRole("button",{name:"Remove “the crowd”",exact:true})]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/characters-${size}.png`});
    tracking = {setting:"track_and_use",effective:"track_and_use",limitedBy:"context_disabled"};
    await chooseOption(select, "track_and_use");
    await expect.poll(()=>writes.length).toBe(1);
    expect(writes[0]).toEqual({path:"/campaigns/"+a,body:{characterTracking:"track_and_use"}});
    await expect(section).toContainText("Character tracking: Track and use in story. Character context is turned off for this installation.");
    matching = {setting:"strict",effective:"strict",limitedBy:null};
    await section.getByRole("radio",{name:"Always ask",exact:true}).click();
    await expect.poll(()=>writes.length).toBe(2);
    expect(writes[1]).toEqual({path:"/campaigns/"+a,body:{characterMatching:"strict"}});
    await expect(section).toContainText("Character matching: Always ask.");
    await expect(page.getByRole("button",{name:"Save story behavior"})).toBeDisabled();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`Settings › Campaign chooses, keeps and clears the Tracking provider at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page);
    const local = "33333333-3333-4333-8333-333333333333", retired = "44444444-4444-4444-8444-444444444444";
    const inherited = "66666666-6666-4666-8666-666666666666";
    const row: Record<string, unknown> = {...rows[0]!, characterTrackingProviderProfileId:null, textProviderProfileId:inherited};
    await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[row,rows[1]]}}));
    await page.route("**/api/v1/providers", route => route.fulfill({json:{providers:[
      {...profileRow,id:local,name:"Local model",providerRole:"text",isDefault:false},
      {...profileRow,id:inherited,name:"OpenAI",providerType:"openai",providerRole:"text",isDefault:false, responseFormatCapability:{
        version:1,model:"fixture",expectedRegistryDigest:"a".repeat(64),advertisedAt:null,
        operations:[{operation:"cast_discovery",streaming:false,status:"unknown",reason:"expired",
          schemaVersion:"cast-discovery-v1",schemaHash:"b".repeat(64),verifiedAt:null,expiresAt:null}] }},
      {...profileRow,id:retired,name:"Retired text",providerRole:"text",isDefault:false,enabled:false},
      {...profileRow,id:"55555555-5555-4555-8555-555555555555",name:"House image",providerRole:"image"}]}}));
    await page.route("**/campaigns/"+a+"/cast/workspace-status", route => route.fulfill({json:{revision:0,boundary:{turnNumber:0,timelineRevision:0},
      capabilities:{editing:true,discovery:true,autoMatch:true,backfill:false,context:false},contextDisabledReason:null,
      counts:{identities:0,details:0,conflicts:0},tracking:null,characterTracking:{setting:null,effective:"track_and_use",limitedBy:null},characterMatching:{setting:null,effective:"confident_v3",limitedBy:null}}}));
    await page.route("**/campaigns/"+a+"/cast/non-character-rules", route => route.fulfill({json:{rules:[]}}));
    await page.goto(url(a)+"#characters");
    const section = page.locator("section#characters"), picker = section.getByRole("combobox",{name:"Tracking provider",exact:true});
    const list = section.locator('wa-select[label="Tracking provider"]');
    await expect(list.locator("wa-option")).toHaveText(["Story provider","Local model","OpenAI"]);
    await expect(section).toContainText("Tracking verification expired.");
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-expired-${size}.png`});
    await expect(picker).toHaveValue("Story provider");
    await expect(section).toContainText("Tracks characters in new turns and in scans of earlier turns. Story provider uses the same provider as the story.");
    expect((await list.locator('[part~="combobox"]').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await chooseOption(picker, local);
    await expect(section).not.toContainText("Tracking verification expired.");
    await expect(section.getByRole("status").filter({hasText:"Tracking provider saved. It applies to turns from now on."})).toBeVisible();
    expect(writes).toEqual([{path:"/campaigns/"+a,body:{characterTrackingProviderProfileId:local}}]);
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-${size}.png`});
    // Opened again, the saved provider is still chosen.
    row.characterTrackingProviderProfileId = local;
    await page.reload();
    await expect(picker).toHaveValue("Local model");
    await chooseOption(picker, "");
    await expect.poll(()=>writes.length).toBe(2);
    expect(writes[1]).toEqual({path:"/campaigns/"+a,body:{characterTrackingProviderProfileId:null}});
    await expect(picker).toHaveValue("Story provider");
    // A saved provider that was turned off stays in the list, with a warning.
    row.characterTrackingProviderProfileId = retired;
    await page.reload();
    await expect(picker).toHaveAttribute("placeholder", "Retired text (unavailable)");
    await expect(section).toContainText("This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.");
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-unavailable-${size}.png`});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("switching during a load or save ignores delayed old responses and preserves the new campaign", async ({page}) => {
  const {writes} = await setup(page);
  let delayedLoad!: () => void;
  let delayedSave!: () => void;
  let saving = false;
  let loading = false;
  await page.route("**/campaigns/"+a+"/illustration-config", async route => {
    loading = true;
    await new Promise<void>(resolve => {delayedLoad=resolve;});
    await route.fulfill({json:{...fixture.illustrationConfig,artStyle:"Old late response"}}).catch(()=>undefined);
  });
  await page.route("**/campaigns/"+a+"/story-memory",async route=>{
    if(route.request().method()==="GET") return route.fallback();
    saving=true;
    await new Promise<void>(resolve=>{delayedSave=resolve;});
    await route.fulfill({json:{...level,level:"max",reviewMode:"enforce"}}).catch(()=>undefined);
  });
  await page.goto(url(a));
  const select=page.getByRole("combobox",{name:"Campaign",exact:true});
  await expect.poll(()=>loading).toBe(true);
  await page.getByRole("combobox",{name:"Memory level",exact:true}).selectOption("max");
  page.once("dialog",d=>d.dismiss());
  await select.selectOption(b);
  await expect(select).toHaveValue(a);
  await page.getByRole("button",{name:"Save memory level"}).click();
  await expect.poll(()=>saving).toBe(true);
  page.once("dialog",d=>d.accept());
  await select.selectOption(b);
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("B watercolor");
  delayedLoad(); delayedSave();
  await expect(page.getByRole("combobox",{name:"Memory level",exact:true})).toHaveValue("standard");
  await page.getByLabel("Art style",{exact:true}).fill("New ink");
  await page.getByRole("button",{name:"Save illustration settings"}).click();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0]).toMatchObject({path:"/campaigns/"+b+"/illustration-config",body:{artStyle:"New ink",refinementPrompt:fixture.illustrationConfig.refinementPrompt,negativePrompt:fixture.illustrationConfig.negativePrompt}});
  await page.evaluate(()=>window.dispatchEvent(new Event("app-identity-changed")));
  await expect(page.getByLabel("Art style",{exact:true})).toHaveCount(0);
});
test("keeps inherited assignments distinct from explicit campaign choices and exposes scoped model inventory", async ({page}) => {
  const {writes} = await setup(page);
  const textId = "44444444-4444-4444-8444-444444444444";
  const imageId = "55555555-5555-4555-8555-555555555555";
  const secondImage = "66666666-6666-4666-8666-666666666666";
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[
    {...profileRow,id:textId,name:"House text",providerRole:"text"}, {...profileRow,id:imageId,name:"House image",providerRole:"image"}, {...profileRow,id:secondImage,isDefault:false,name:"Segment art",providerRole:"image"}
  ]}}));
  let inventories=0;
  await page.route("**/providers/"+imageId+"/models*",route=>{inventories++;return route.fulfill({json:{models:[{id:"image-model",displayName:"Image model"}]}});});
  await page.goto(url(a));
  const provider=page.getByRole("combobox",{name:"Text provider assignment",exact:true});
  await expect(provider).toHaveValue("");
  await expect(provider.locator("option:checked")).toContainText("House text");
  await provider.selectOption(textId);
  await page.getByRole("button",{name:"Save provider assignments"}).click();
  await expect.poll(()=>writes.length).toBe(1);
  await provider.selectOption("");
  await page.getByRole("button",{name:"Save provider assignments"}).click();
  await expect.poll(()=>writes.length).toBe(2);
  expect(writes.map(item=>item.body)).toEqual([{textProviderProfileId:textId},{textProviderProfileId:null}]);
  expect(inventories).toBe(0);
  await page.getByRole("button",{name:"Load image models"}).click();
  await expect.poll(()=>inventories).toBe(1);
  await expect(page.locator("datalist option[value=image-model]")).toHaveCount(1);
  const segment = page.getByRole("combobox",{name:"Segment image provider",exact:true});
  await segment.selectOption(secondImage);
  await page.getByRole("button",{name:"Save illustration settings"}).click();
  await expect.poll(()=>writes.length).toBe(3);
  const assignment = page.getByRole("combobox",{name:"Image provider assignment",exact:true});
  await expect(assignment).toHaveValue("");
  await assignment.selectOption(imageId);
  await page.getByRole("button",{name:"Save provider assignments"}).click();
  await expect.poll(()=>writes.length).toBe(4);
  expect(writes[2]).toMatchObject({path:"/campaigns/"+a+"/illustration-config",body:{providerProfileId:secondImage}});
  expect(writes[2]!.body).not.toHaveProperty("imageProviderProfileId");
  expect(writes[3]).toEqual({path:"/campaigns/"+a,body:{imageProviderProfileId:imageId}});
  await expect(segment).toHaveValue(secondImage);
  await segment.selectOption("");
  await page.getByRole("combobox",{name:"Automatic source",exact:true}).selectOption("generate_only");
  await page.getByRole("button",{name:"Save illustration settings"}).click();
  await expect(page.getByRole("status").filter({hasText:"Choose a segment image provider"})).toBeVisible();
  expect(writes).toHaveLength(4);
});
test("retains denied drafts and keeps the next campaign usable",async({page})=>{
  const {writes} = await setup(page);
  await page.route("**/campaigns/"+a+"/illustration-config",route=>route.request().method()==="PUT"
    ? route.fulfill({status:403,json:{message:"Permission denied"}}) : route.fallback());
  await page.goto(url(a));
  await page.getByLabel("Art style",{exact:true}).fill("Denied draft");
  await page.getByRole("button",{name:"Save illustration settings"}).click();
  await expect(page.getByRole("status").filter({hasText:"Permission denied"})).toBeVisible();
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("Denied draft");
  page.once("dialog",dialog=>dialog.accept());
  await page.getByRole("combobox",{name:"Campaign",exact:true}).selectOption(b);
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("B watercolor");
  expect(writes).toEqual([]);
});

test("campaign management routes retain operations and direct full configuration to Settings",async({page})=>{
  await setup(page);
  for(const [section,operation,removed] of [
    ["overview","#overview-form input[name=title]","#overview-form select[name=turnControlStyle]"],
    ["chronicle","[data-action=rebuild-memory]","#chronicle-form select[name=enabled]"],
    ["illustrations","[data-action=backfill-images]","#illustrations-form input[name=artStyle]"]
  ]) {
    await page.goto(base+"/app/campaigns/"+a+"/"+section);
    await expect(page.locator(operation!)).toBeVisible();
    await expect(page.locator(removed!)).toHaveCount(0);
    await expect(page.locator("#campaign-section a[data-campaign-settings-group]")).toHaveAttribute("href",new RegExp("section=campaign.*campaignId="+a));
  }
});

test("fences changes to the original turn style, turn number and state revision and preserves a conflicted draft",async({page})=>{
  const {writes} = await setup(page);
  await page.goto(url(a));
  const style = page.getByRole("combobox",{name:"Play Mode",exact:true});
  await expect(page.locator("[data-play-mode-locked]")).toHaveText("Play Mode can't change after the first turn. Action only and Flexible can still be switched.");
  await expect(style.locator("option[value=flexible_scene]")).toHaveAttribute("disabled","");
  await style.selectOption("flexible_action");
  await page.getByRole("button",{name:"Save story behavior"}).click();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0]?.body).toEqual({turnControlStyle:"flexible_action",expectedTurnControlStyle:"action_only",expectedActiveTurnNumber:1,expectedStateRevision:4});
  await page.route("**/campaigns/"+a,route=>route.fulfill({status:409,json:{message:"Campaign changed."}}));
  await style.selectOption("action_only");
  await page.getByRole("button",{name:"Save story behavior"}).click();
  await expect(page.getByRole("status").filter({hasText:"Campaign changed"})).toBeVisible();
  await expect(style).toHaveValue("action_only");
});

test("saves Chronicle retrieval independently and reports the queued indexing job", async ({page}) => {
  const {writes} = await setup(page);
  let saved: unknown;
  await page.route("**/campaigns/"+a+"/memory/embedding-config", async route => {
    if (route.request().method() === "GET") return route.fallback();
    saved = route.request().postDataJSON();
    return route.fulfill({json:{jobId: "22222222-2222-4222-8222-222222222233"}});
  });
  await page.goto(url(a));
  await page.getByLabel("Query prefix").fill("question:");
  await page.getByLabel("Production implementation").selectOption("chunked_hybrid");
  await page.getByRole("button",{name:"Save & index"}).click();
  await expect(page.getByRole("status").filter({hasText:"Indexing queued"})).toBeVisible();
  expect(saved).toMatchObject({queryPrefix:"question:",retrievalImplementation:"chunked_hybrid",model:"fixture",enabled:false});
  expect(writes).toEqual([]);
  await expect(page.getByRole("link",{name:"Chronicle indexing and context preview"})).toHaveAttribute("href","/app/campaigns/"+a+"/chronicle");
});

test("keeps old text assignments inactive until an embedding profile and model are explicitly saved", async ({page}) => {
  await setup(page);
  const textId = "44444444-4444-4444-8444-444444444442";
  const embeddingId = "44444444-4444-4444-8444-444444444443";
  let saved = {...config, enabled:true, providerProfileId:textId, model:"old-text-model"};
  const inventories: string[] = [];
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[
    {...profileRow,id:textId,name:"Story",providerRole:"text"},
    {...profileRow,id:embeddingId,name:"Chronicle",providerRole:"embedding"}
  ]}}));
  await page.route("**/api/v1/providers/*/models*",route=>{
    inventories.push(route.request().url());
    return route.fulfill({json:{models:[{id:"vector-model", displayName:"Vector model"}]}});
  });
  await page.route("**/campaigns/"+a+"/memory/embedding-config",route=>{
    if (route.request().method() === "GET") return route.fulfill({json:saved});
    saved = route.request().postDataJSON();
    return route.fulfill({json:{...saved,jobId:b}});
  });
  await page.goto(url(a));
  const provider = page.getByLabel("Embedding provider");
  const model = page.getByLabel("Embedding model",{exact:true});
  const inventory = page.getByRole("button",{name:"Load embedding models"});
  const warning = page.getByText(/Chronicle is using lexical retrieval/);
  const save = page.getByRole("button",{name:"Save & index"});
  await expect(warning).toBeVisible();
  await expect(provider).toHaveValue("");
  await expect(inventory).toBeDisabled();
  await captureEvidence(provider.locator("xpath=ancestor::form"), {path:`test-results/review-assets/settings-panel/embedding-warning.png`});
  await provider.selectOption(embeddingId);
  await expect(model).toHaveValue("fixture");
  await model.fill("");
  await inventory.click();
  await expect(page.locator("#campaign-embedding-models option")).toHaveCount(1);
  expect(inventories).toHaveLength(1);
  expect(inventories[0]).toContain("/providers/"+embeddingId+"/models");
  await save.click();
  await expect(page.getByText("Choose an embedding model.")).toBeVisible();
  expect(saved.providerProfileId).toBe(textId);
  await model.fill("vector-model");
  await save.click();
  await expect(page.getByText(/Indexing queued/)).toBeVisible();
  await expect(warning).toBeHidden();
  expect(saved).toMatchObject({enabled:true,providerProfileId:embeddingId,model:"vector-model"});
  await page.reload();
  await expect(provider).toHaveValue(embeddingId);
  await expect(model).toHaveValue("vector-model");
  await expect(warning).toBeHidden();
  await captureEvidence(provider.locator("xpath=ancestor::form"), {path:`test-results/review-assets/settings-panel/embedding-saved.png`});
});

test("offers the provider's current embedding model when the campaign has a different one", async ({page}) => {
  await setup(page);
  const first = "44444444-4444-4444-8444-444444444443";
  const second = "44444444-4444-4444-8444-444444444444";
  const third = "44444444-4444-4444-8444-444444444445";
  const current = "text-embedding-qwen3-embedding-8b-with-a-long-local-file-name-q8_0";
  let saved = {...config, enabled:true, providerProfileId:first, model:"old-model"};
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[
    {...profileRow,id:first,name:"Chronicle",providerRole:"embedding",defaultModel:current},
    {...profileRow,id:second,name:"Backup",providerRole:"embedding",defaultModel:"backup-model",isDefault:false},
    {...profileRow,id:third,name:"No model",providerRole:"embedding",defaultModel:"",isDefault:false}
  ]}}));
  await page.route("**/campaigns/"+a+"/memory/embedding-config",route=>{
    if (route.request().method() === "GET") return route.fulfill({json:saved});
    saved = route.request().postDataJSON();
    return route.fulfill({json:{...saved,jobId:b}});
  });
  await page.goto(url(a));
  const provider = page.getByLabel("Embedding provider");
  const model = page.getByLabel("Embedding model",{exact:true});
  const save = page.getByRole("button",{name:"Save & index"});
  const notice = page.getByText(/This campaign has a different one/);
  const use = page.getByRole("button",{name:"Use this model"});
  await expect(model).toHaveValue("old-model");
  await expect(notice).toBeVisible();
  await expect(save).toBeDisabled();
  await captureEvidence(provider.locator("xpath=ancestor::form"), {path:`test-results/review-assets/settings-panel/${mode}-embedding-model-differs.png`});
  await page.setViewportSize({width:390,height:900});
  await expect(use).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await captureEvidence(provider.locator("xpath=ancestor::form"), {path:`test-results/review-assets/settings-panel/${mode}-embedding-model-differs-mobile.png`});

  await provider.selectOption(second);
  await expect(model).toHaveValue("backup-model");
  await expect(notice).toBeHidden();
  await provider.selectOption(third);
  await expect(model).toHaveValue("");
  await expect(notice).toBeHidden();

  await provider.selectOption(first);
  await model.fill("another-model");
  await use.click();
  await expect(model).toHaveValue(current);
  await expect(model).toBeFocused();
  await expect(notice).toBeHidden();
  await save.click();
  await expect(page.getByText(/Indexing queued/)).toBeVisible();
  expect(saved).toMatchObject({enabled:true,providerProfileId:first,model:current});
});

test("returning to A reloads a committed save whose response was delayed during A to B", async ({page}) => {
  await setup(page);
  let length = rows[0]!.storyLengthProfile;
  let committed = false;
  let release!: () => void;
  await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[{...rows[0],storyLengthProfile:length},rows[1]]}}));
  await page.route("**/api/v1/campaigns/"+a, async route => {
    length = route.request().postDataJSON().storyLengthProfile;
    committed = true;
    await new Promise<void>(resolve => {release=resolve;});
    await route.fulfill({json:{...rows[0],storyLengthProfile:length}}).catch(()=>undefined);
  });
  await page.goto(url(a));
  const picker = page.getByRole("combobox",{name:"Campaign",exact:true});
  await page.getByLabel("Response length").selectOption("extended");
  await page.getByRole("button",{name:"Save story behavior"}).click();
  await expect.poll(()=>committed).toBe(true);
  page.once("dialog",dialog=>dialog.accept());
  await chooseOption(picker, b);
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("B watercolor");
  await chooseOption(picker, a);
  release();
  await expect(page.getByLabel("Response length")).toHaveValue("extended");
  await expect(page.getByRole("button",{name:"Save story behavior"})).toBeDisabled();
});

test("assignment saves refresh inherited provider options, image counts and inventories while retaining section drafts", async ({page})=>{
  const {writes} = await setup(page);
  const img1 = "44444444-4444-4444-8444-444444444440";
  const img2 = "44444444-4444-4444-8444-444444444441";
  const txt1 = "44444444-4444-4444-8444-444444444442";
  const txt2 = "44444444-4444-4444-8444-444444444443";
  const profiles = [[img1,"image",2],[img2,"image",1],[txt1,"text",1],[txt2,"text",1]] as const;
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:profiles.map(([id,providerRole,count])=>({
    ...profileRow,id,providerRole,name:id,isDefault:id === txt1,configuration:{defaultImageCount:count}
  }))}}));
  await page.route("**/api/v1/campaigns/"+a+"/illustration-config",route=>route.request().method() === "GET"
    ? route.fulfill({json:{...fixture.illustrationConfig,updatedAt:null,providerProfileId:null,imagesPerSegment:1}}) : route.fallback());
  await page.route("**/api/v1/providers/*/models*",route=>route.fulfill({json:{models:[{id:"old-model",displayName:"Old model"}]}}));
  await page.goto(url(a));
  const images = page.getByLabel("Image provider assignment");
  const text = page.getByLabel("Text provider assignment");
  const save = page.getByRole("button",{name:"Save provider assignments"});
  const inventory = page.getByRole("button",{name:"Load image models"});
  const count = page.getByLabel("Images per segment");
  const embedding = page.getByLabel("Embedding provider");
  await expect(inventory).toBeDisabled();
  await expect(embedding).toHaveValue("");
  await expect(embedding.locator("option")).toHaveCount(1);
  await expect(page.getByRole("button",{name:"Load embedding models"})).toBeDisabled();
  await page.getByLabel("Art style",{exact:true}).fill("Draft ink");
  await page.getByLabel("Query prefix").fill("Draft query");
  await images.selectOption(img1);
  await text.selectOption(txt2);
  await save.click();
  await expect(inventory).toBeEnabled();
  await expect(count).toHaveValue("2");
  await expect(embedding).toHaveValue("");
  await expect(embedding.locator("option")).toHaveCount(1);
  await expect(page.getByLabel("Query prefix")).toHaveValue("Draft query");
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("Draft ink");
  await inventory.click();
  await expect(page.locator("#campaign-image-models option")).toHaveCount(1);
  await images.selectOption(img2);
  await save.click();
  await expect(page.locator("#campaign-image-models option")).toHaveCount(0);
  await expect(count).toHaveValue("1");
  await page.getByRole("button",{name:"Save illustration settings"}).click();
  await expect.poll(()=>writes.length).toBe(3);
  await images.selectOption(img1);
  await save.click();
  await expect(save).toBeDisabled();
  await expect(count).toHaveValue("1");
  await expect(page.getByRole("button",{name:"Save illustration settings"})).toBeDisabled();
});

test("initial missing segment configuration uses the owner's image count while a saved count stays explicit",async({page})=>{
  await setup(page);
  const id = "44444444-4444-4444-8444-444444444440";
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[{...profileRow,id,providerRole:"image",name:"Illustrations",configuration:{defaultImageCount:2}}]}}));
  await page.route("**/campaigns/"+a+"/illustration-config",route=>route.fulfill({json:{...fixture.illustrationConfig,updatedAt:null,providerProfileId:null,imagesPerSegment:1}}));
  await page.route("**/campaigns/"+b+"/illustration-config",route=>route.fulfill({json:{...fixture.illustrationConfig,providerProfileId:null,imagesPerSegment:1}}));
  await page.goto(url(a));
  await expect(page.getByLabel("Images per segment")).toHaveValue("2");
  await page.getByRole("combobox",{name:"Campaign",exact:true}).selectOption(b);
  await expect(page.getByLabel("Images per segment")).toHaveValue("1");
});

for (const source of ["segment", "campaign"] as const) {
  test(`unavailable explicit ${source} image profile cannot use another profile's inventory or initial count`, async ({page}) => {
    await setup(page);
    const unavailableId = "44444444-4444-4444-8444-444444444440";
    const defaultId = "44444444-4444-4444-8444-444444444441";
    await page.route("**/api/v1/providers", route => route.fulfill({json:{providers:[
      {...profileRow, id:unavailableId, name:"Retired image profile", providerRole:"image", enabled:false, isDefault:false},
      {...profileRow, id:defaultId, name:"Owner default", providerRole:"image", configuration:{defaultImageCount:2}}
    ]}}));
    await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[
      {...rows[0],imageProviderProfileId:source === "campaign" ? unavailableId : defaultId}
    ]}}));
    await page.route("**/campaigns/"+a+"/illustration-config", route => route.fulfill({json:{
      ...fixture.illustrationConfig, providerProfileId:source === "segment" ? unavailableId : null,
      updatedAt:source === "segment" ? fixture.illustrationConfig.updatedAt : null, imagesPerSegment:1
    }}));
    const requested: string[] = [];
    await page.route("**/api/v1/providers/*/models*", route => {
      requested.push(new URL(route.request().url()).pathname);
      return route.fulfill({json:{models:[{id:"owner-model",displayName:"Owner model"}]}});
    });
    await page.goto(url(a));
    const selected = page.getByLabel(source === "segment" ? "Segment image provider" : "Image provider assignment");
    await expect(selected.locator("option:checked")).toContainText("unavailable");
    const inventory = page.getByRole("button",{name:"Load image models"});
    await expect(inventory).toBeVisible();
    if (await inventory.isEnabled()) await inventory.click();
    await expect(inventory).toBeDisabled();
    expect(requested).toEqual([]);
    await expect(page.getByLabel("Images per segment")).toHaveValue("1");

    await selected.selectOption("");
    if (source === "campaign") await page.getByRole("button",{name:"Save provider assignments"}).click();
    await expect(inventory).toBeEnabled();
    await expect(page.getByLabel("Images per segment")).toHaveValue(source === "segment" ? "1" : "2");
    await inventory.click();
    await expect(page.locator("#campaign-image-models option")).toHaveCount(1);
    expect(requested).toEqual(["/api/v1/providers/"+defaultId+"/models"]);
  });
}
