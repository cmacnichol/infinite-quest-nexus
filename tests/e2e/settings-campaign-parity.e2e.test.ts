import { expect, test, type Page } from "@playwright/test";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { chooseOption, chosenValue, optionsOf, tick } from "./helpers/controls.js";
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
const url = (id: string, section: string, back?: string) => `${base}/app/campaigns/${id}/${section}${back ? `?${new URLSearchParams({returnTo:back})}` : ""}`;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("shows nothing of a campaign that the player does not own, and leads to no other site", async ({page}) => {
  const {writes,reads} = await setup(page);
  for (const id of ["bad",foreign]) {
    await page.goto(url(id,"story","//untrusted.invalid"));
    await expect(page.getByRole("heading",{name:"This campaign could not be loaded"})).toBeVisible();
    await expect(page.getByRole("link",{name:"Back to campaigns"})).toHaveAttribute("href","/app/campaigns");
    await expect(page.getByRole("button",{name:"Save story behavior"})).toHaveCount(0);
    await expect(page.locator('a[href*="untrusted"]')).toHaveCount(0);
  }
  expect(reads.some(path=>path.includes(foreign))).toBe(false);
  expect(writes).toEqual([]);
});

test("old links to the settings of a campaign open its page, at the same settings", async ({page}) => {
  await setup(page);
  const story = `/app/story/${a}?turn=2`, old = (hash: string, more = {}) => `${base}/app/settings?${new URLSearchParams({section:"campaign",campaignId:a,...more})}${hash}`;
  for (const [hash,section,heading] of [["#story","story","Story behavior"],["#memory","story#memory","Campaign memory"],["#chronicle","chronicle","Semantic Retrieval"],["#illustrations","illustrations","Automatic pictures"]] as const) {
    await page.goto(old(hash));
    await expect(page).toHaveURL(url(a,section));
    await expect(page.getByRole("heading",{name:heading,exact:true})).toBeInViewport();
  }
  await page.goto(old("",{returnTo:story}));
  await expect(page.getByRole("link",{name:"Return to story"})).toHaveAttribute("href",story);
  await page.goto(`${base}/app/settings?section=campaign`);
  await expect(page).toHaveURL(`${base}/app/campaigns`);
});

for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`the settings of a campaign are on its own page at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page), story = `/app/story/${a}?turn=2`;
    await page.goto(url(a,"story",story));
    await expect(page.getByRole("link",{name:"Return to story"})).toHaveAttribute("href",story);
    const length = page.getByRole("combobox",{name:"Response length",exact:true}), save = page.getByRole("button",{name:"Save story behavior"});
    await expect(save).toBeDisabled();
    await expect(page.locator('wa-select[label="Memory level"] wa-option[value=enhanced]')).toHaveAttribute("disabled","");
    await chooseOption(length,"brief");
    await save.click();
    await expect(page.getByRole("status").filter({hasText:"Story behavior saved."})).toBeVisible();
    expect(writes).toEqual([{path:"/campaigns/"+a,body:{storyLengthProfile:"brief"}}]);
    await expect(save).toBeDisabled();
    expect(await fits(page)).toBe(true);
    await captureEvidence(page, {path:`test-results/review-assets/settings-panel/campaign-${size}.png`,fullPage:true});
    // Every section keeps the way back, and has only its own settings.
    for (const [name,heading] of [["Chronicle","Semantic Retrieval"],["Illustrations","Automatic pictures"]] as const) {
      await page.getByRole("navigation",{name:"Campaign sections"}).getByRole("link",{name,exact:true}).click();
      await expect(page.getByRole("heading",{name:heading,exact:true})).toBeVisible();
      await expect(page.getByRole("link",{name:"Return to story"})).toHaveAttribute("href",story);
      await expect(length).toHaveCount(0);
      expect(await fits(page)).toBe(true);
    }
  });
}

for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`the Characters section saves Character tracking and matching at once at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page);
    let tracking: Record<string, unknown> = {setting:null,effective:"track_and_use",limitedBy:null};
    let matching: Record<string, unknown> = {setting:null,effective:"confident_v3",limitedBy:null};
    await page.route("**/campaigns/"+a+"/cast/workspace-status", route => route.fulfill({json:{revision:0,boundary:{turnNumber:0,timelineRevision:0},
      capabilities:{editing:true,discovery:true,autoMatch:true,backfill:false,context:false},contextDisabledReason:null,
      counts:{identities:0,details:0,conflicts:0},tracking:null,characterTracking:tracking,characterMatching:matching}}));
    await page.route("**/campaigns/"+a+"/cast/non-character-rules", route => route.fulfill({json:{rules:["the crowd"]}}));
    await page.goto(url(a, "characters"));
    const section = page.locator(".campaign-character-settings");
    await expect(section.getByRole("heading",{name:"Character tracking and matching",exact:true})).toBeInViewport();
    const select = section.getByRole("combobox",{name:"Character tracking",exact:true});
    // A choice that cannot be made again is named by the placeholder.
    await expect(select).toHaveAttribute("placeholder", "Installation default");
    const list = section.locator('wa-select[label="Character tracking"]');
    await expect(list.locator("wa-option:not([disabled])")).toHaveText(["Off","Track characters","Track and use in story"]);
    await expect(section).toContainText("Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.");
    await expect(section).toContainText("Character tracking: Installation default (Track and use in story).");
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
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`the Characters section chooses, keeps and clears the Tracking provider at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page);
    const local = "33333333-3333-4333-8333-333333333333", retired = "44444444-4444-4444-8444-444444444444";
    const inherited = "66666666-6666-4666-8666-666666666666";
    const row: Record<string, unknown> = {...rows[0]!, characterTrackingProviderChoice:"story", textProviderProfileId:inherited};
    await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[row,rows[1]]}}));
    const expired = {version:1,model:"fixture",expectedRegistryDigest:"a".repeat(64),advertisedAt:null,
      operations:[{operation:"cast_discovery",streaming:false,status:"unknown",reason:"expired",
        schemaVersion:"cast-discovery-v1",schemaHash:"b".repeat(64),verifiedAt:null,expiresAt:null}]};
    // The server checks the local model by itself, so its expired entry does not matter. It cannot check a direct OpenRouter model.
    await page.route("**/api/v1/providers", route => route.fulfill({json:{providers:[
      {...profileRow,id:local,name:"Local model",providerRole:"text",isDefault:false,responseFormatCapability:expired},
      {...profileRow,id:inherited,name:"OpenRouter",providerType:"openrouter",providerRole:"text",isDefault:false,responseFormatCapability:expired},
      {...profileRow,id:retired,name:"Retired text",providerRole:"text",isDefault:false,enabled:false},
      {...profileRow,id:"55555555-5555-4555-8555-555555555555",name:"House image",providerRole:"image"}]}}));
    await page.route("**/campaigns/"+a+"/cast/workspace-status", route => route.fulfill({json:{revision:0,boundary:{turnNumber:0,timelineRevision:0},
      capabilities:{editing:true,discovery:true,autoMatch:true,backfill:false,context:false},contextDisabledReason:null,
      counts:{identities:0,details:0,conflicts:0},tracking:null,characterTracking:{setting:null,effective:"track_and_use",limitedBy:null},characterMatching:{setting:null,effective:"confident_v3",limitedBy:null}}}));
    await page.route("**/campaigns/"+a+"/cast/non-character-rules", route => route.fulfill({json:{rules:[]}}));
    await page.route("**/campaigns/"+a+"/cast/tracking-default", route => route.fulfill({json:{auxiliary:null,problem:null}}));
    await page.goto(url(a, "characters"));
    const section = page.locator(".campaign-character-settings"), picker = section.getByRole("combobox",{name:"Tracking provider",exact:true});
    const list = section.locator('wa-select[label="Tracking provider"]');
    await expect(list.locator("wa-option")).toHaveText(["Default: story model","Story provider","Local model","OpenRouter"]);
    await expect(section).toContainText("Tracking verification expired. Nexus cannot check this OpenRouter model by itself. Choose an OpenRouter preset, or another tracking provider in the character settings.");
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-expired-${size}.png`});
    await expect(picker).toHaveValue("Story provider");
    await expect(section).toContainText("Tracks characters in new turns and in scans of earlier turns. Default is the campaign's Auxiliary model when it can track characters, and else the story model. Story provider is always the story model.");
    await expect(section).toContainText("Default now uses the story model, because there is no default Auxiliary model.");
    await expect(section.getByRole("button",{name:/^Check/})).toHaveCount(0);
    expect((await list.locator('[part~="combobox"]').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await chooseOption(picker, local);
    await expect(section).not.toContainText("Tracking verification expired.");
    await expect(section.getByRole("status").filter({hasText:"Tracking provider saved. It applies to turns from now on."})).toBeVisible();
    expect(writes).toEqual([{path:"/campaigns/"+a,body:{characterTrackingProviderChoice:local}}]);
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-${size}.png`});
    // Opened again, the saved provider is still chosen.
    row.characterTrackingProviderChoice = local;
    await page.reload();
    await expect(picker).toHaveValue("Local model");
    await chooseOption(picker, "story");
    await expect.poll(()=>writes.length).toBe(2);
    expect(writes[1]).toEqual({path:"/campaigns/"+a,body:{characterTrackingProviderChoice:"story"}});
    await expect(picker).toHaveValue("Story provider");
    // A saved provider that was turned off stays in the list, with a warning.
    row.characterTrackingProviderChoice = retired;
    await page.reload();
    await expect(picker).toHaveAttribute("placeholder", "Retired text (unavailable)");
    await expect(section).toContainText("This provider cannot track characters now. New turns are not tracked until you choose another provider or enable it.");
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-provider-unavailable-${size}.png`});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const [size,width] of [["desktop",1440],["mobile",390]] as const) {
  test(`the Characters section says which model the default is and checks it at ${size}`, async ({page}) => {
    await page.setViewportSize({width,height:900});
    const {writes} = await setup(page), auxiliary = {providerProfileId:"77777777-7777-4777-8777-777777777777",name:"House auxiliary",model:"fixture-small"};
    const row: Record<string, unknown> = {...rows[0]!, characterTrackingProviderChoice:"default", auxiliaryModelChoice:"default", textProviderProfileId:textId};
    let problem: string | null = null;
    await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[row,rows[1]]}}));
    await page.route("**/api/v1/providers", route => route.fulfill({json:{providers:[{...profileRow,id:textId,name:"House text",providerRole:"text"},
      {...profileRow,id:"33333333-3333-4333-8333-333333333333",name:"Local model",providerRole:"text",isDefault:false},{...profileRow,id:auxiliary.providerProfileId,name:auxiliary.name,providerRole:"auxiliary"}]}}));
    await page.route("**/campaigns/"+a+"/cast/workspace-status", route => route.fulfill({json:{revision:0,boundary:{turnNumber:0,timelineRevision:0},
      capabilities:{editing:true,discovery:true,autoMatch:true,backfill:false,context:false},contextDisabledReason:null,
      counts:{identities:0,details:0,conflicts:0},tracking:null,characterTracking:{setting:"track_and_use",effective:"track_and_use",limitedBy:null},characterMatching:{setting:"confident_v3",effective:"confident_v3",limitedBy:null}}}));
    await page.route("**/campaigns/"+a+"/cast/non-character-rules", route => route.fulfill({json:{rules:[]}}));
    await page.route("**/campaigns/"+a+"/cast/tracking-default", route => route.fulfill({json:{auxiliary,problem}}));
    await page.route("**/campaigns/"+a+"/cast/tracking-default/check", async route => { await new Promise(done => setTimeout(done,300)); problem = null; await route.fulfill({json:{auxiliary,problem}}); });
    await page.goto(url(a, "characters"));
    const section = page.locator(".campaign-character-settings"), picker = section.getByRole("combobox",{name:"Tracking provider",exact:true}), check = section.getByRole("button",{name:/^Check/});
    await expect(picker).toHaveValue("Default: House auxiliary");
    await expect(section.locator('wa-select[label="Tracking provider"] wa-option')).toHaveText(["Default: House auxiliary","Story provider","House text","Local model"]);
    await expect(section).toContainText("Default now uses fixture-small. When it cannot read a turn, the story model reads that turn.");
    await expect(check).toHaveCount(0);
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-default-${size}.png`});
    // The Auxiliary model fails the check, so the story model tracks until somebody checks it again.
    problem = "invalid_answer";
    await page.reload();
    await expect(picker).toHaveValue("Default: story model");
    await expect(section).toContainText("Default now uses the story model instead of House auxiliary. The model did not copy a short test text correctly.");
    await captureEvidence(section, {path:`test-results/review-assets/settings-panel/tracking-default-refused-${size}.png`});
    expect(await fits(page)).toBe(true);
    expect((await check.boundingBox())!.height).toBeGreaterThanOrEqual(width < 600 ? 44 : 32);
    await check.click();
    await expect(section.getByRole("status").filter({hasText:"Checking… This can take a minute."})).toBeVisible();
    await expect(section.getByRole("status").filter({hasText:"The model can track characters."})).toBeVisible();
    await expect(check).toHaveCount(0);
    await expect(picker).toHaveValue("Default: House auxiliary");
    await expect(picker).toBeFocused();
    expect(writes).toEqual([]);
  });
}

test("Max memory can check each turn, and a server without a level does not offer it", async ({page}) => {
  const {writes} = await setup(page);
  await page.goto(url(a,"story"));
  const level = page.getByRole("combobox",{name:"Memory level",exact:true}), check = page.getByRole("checkbox",{name:/Check continuity/}), save = page.getByRole("button",{name:"Save campaign memory"});
  await expect(check).toBeDisabled();
  await chooseOption(level,"max");
  await tick(check,true);
  await save.click();
  await expect(page.getByRole("status").filter({hasText:"Campaign memory saved."})).toBeVisible();
  expect(writes).toEqual([{path:"/campaigns/"+a+"/story-memory",body:{level:"max",continuityReviewEnabled:true}}]);
});

test("the browser asks before unsaved settings are left, and a save that was on its way is there on return", async ({page}) => {
  await setup(page);
  let length = rows[0]!.storyLengthProfile, release!: () => void, committed = false;
  await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[{...rows[0],storyLengthProfile:length},rows[1]]}}));
  await page.route("**/api/v1/campaigns/"+a, async route => {
    length = route.request().postDataJSON().storyLengthProfile;
    committed = true;
    await new Promise<void>(resolve => {release=resolve;});
    await route.fulfill({json:{...rows[0],storyLengthProfile:length}}).catch(()=>undefined);
  });
  await page.goto(url(a,"story"));
  const picker = page.getByRole("combobox",{name:"Response length",exact:true}), elsewhere = page.getByRole("link",{name:"Illustrations",exact:true});
  await chooseOption(picker,"extended");
  page.once("dialog",dialog=>dialog.dismiss());
  await elsewhere.click();
  await expect(page).toHaveURL(url(a,"story"));
  await expect(picker).toHaveValue("Extended");
  await page.getByRole("button",{name:"Save story behavior"}).click();
  await expect.poll(()=>committed).toBe(true);
  page.once("dialog",dialog=>dialog.accept());
  await elsewhere.click();
  await expect(page).toHaveURL(url(a,"illustrations"));
  release();
  await page.goBack();
  await expect(picker).toHaveValue("Extended");
  await expect(page.getByRole("button",{name:"Save story behavior"})).toBeDisabled();
});

test("another account sees nothing of the open campaign, and the page is loaded again for it", async ({page}) => {
  const {reads} = await setup(page);
  await page.goto(url(a,"illustrations"));
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("A ink");
  await page.getByLabel("Art style",{exact:true}).fill("Typed by the first account");
  const before = reads.filter(path=>path === "/campaigns").length, loaded = page.waitForEvent("load");
  await page.evaluate(()=>window.dispatchEvent(new Event("app-identity-changed")));
  await loaded;
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("A ink");
  expect(reads.filter(path=>path === "/campaigns").length).toBe(before + 1);
});

const textId = "44444444-4444-4444-8444-444444444444", imageId = "55555555-5555-4555-8555-555555555555", secondImage = "66666666-6666-4666-8666-666666666666";

test("the player's default provider stays different from the same provider chosen for the campaign", async ({page}) => {
  const {writes} = await setup(page);
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[{...profileRow,id:textId,name:"House text",providerRole:"text"}]}}));
  await page.goto(url(a,"story"));
  const provider = page.getByRole("combobox",{name:"Text provider",exact:true}), save = page.getByRole("button",{name:"Save story behavior"});
  await expect(provider).toHaveValue("Use my default provider");
  await expect(optionsOf(page.locator('wa-select[label="Text provider"]'))).toHaveText(["Use my default provider","House text (default)"]);
  for (const [value,sent] of [[textId,textId],["",null]] as const) {
    await chooseOption(provider,value);
    await save.click();
    await expect(save).toBeDisabled();
    expect(writes.at(-1)).toEqual({path:"/campaigns/"+a,body:{textProviderProfileId:sent}});
  }
  expect(writes).toHaveLength(2);
});

test("a campaign keeps the default Auxiliary model, leaves the work to its story model, or names a profile", async ({page}) => {
  const {writes} = await setup(page);
  const main = "77777777-7777-4777-8777-777777777777", own = "88888888-8888-4888-8888-888888888888", row: Record<string, unknown> = {...rows[0]!};
  const auxiliary = {...profileRow,providerRole:"auxiliary"}, second = {...auxiliary,id:own,isDefault:false,name:"Desk model",defaultModel:"fixture-tiny",enabled:true};
  await page.route("**/api/v1/campaigns",route=>route.fulfill({json:{campaigns:[row,rows[1]!]}}));
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[{...profileRow,id:textId,name:"House text",providerRole:"text"},{...auxiliary,id:main,name:"House auxiliary",defaultModel:"fixture-small"},second]}}));
  await page.goto(url(a,"story"));
  const choice = page.getByRole("combobox",{name:"Auxiliary model",exact:true}), save = page.getByRole("button",{name:"Save story behavior"});
  await expect(choice).toHaveValue("Default: House auxiliary");
  await expect(optionsOf(page.locator('wa-select[label="Auxiliary model"]'))).toHaveText(["Default: House auxiliary","Story model","House auxiliary","Desk model"]);
  await expect(page.getByText("Default now uses fixture-small. Character tracking uses it too, unless Tracking provider in the character settings says otherwise.")).toBeVisible();
  await page.getByRole("heading",{name:"Story behavior",exact:true}).scrollIntoViewIfNeeded();
  await captureEvidence(page,{path:"test-results/review-assets/auxiliary-choice/campaign-default.png",fullPage:true});
  for (const value of ["story","default",own]) {
    await chooseOption(choice,value);
    await save.click();
    await expect(save).toBeDisabled();
    expect(writes.at(-1)).toEqual({path:"/campaigns/"+a,body:{auxiliaryModelChoice:value}});
  }
  expect(writes).toHaveLength(3);

  row.auxiliaryModelChoice = own; second.enabled = false;
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await expect(choice).toHaveValue("Desk model (unavailable)");
  const problem = page.getByText("The saved profile is unavailable. The story model does the supporting work of this campaign");
  await problem.scrollIntoViewIfNeeded();
  await expect(problem).toBeVisible();
  expect(await fits(page)).toBe(true);
  await captureEvidence(page,{path:"test-results/review-assets/auxiliary-choice/campaign-unavailable-phone.png"});
});

test("portraits go with a picture request only when the owner switches it on, and the page says when they did not", async ({page},info) => {
  const {writes} = await setup(page);
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[
    {...profileRow,id:imageId,name:"House image",providerRole:"image"}, {...profileRow,id:secondImage,isDefault:false,name:"Remote art",providerRole:"image",providerType:"sogni"}
  ]}}));
  await page.goto(url(a,"illustrations"));
  const portraits = page.getByRole("checkbox",{name:"Send portraits with the picture request"}), save = page.getByRole("button",{name:"Save picture settings"});
  await expect(portraits).not.toBeChecked();
  await expect(page.getByText("The portraits go to your image provider")).toBeVisible();
  await tick(portraits,true);
  await chooseOption(page.getByRole("combobox",{name:"Provider for automatic pictures",exact:true}),secondImage);
  const unsupported = page.getByText("The chosen image provider gets no portraits.");
  await expect(unsupported).toBeVisible();
  await chooseOption(page.getByRole("combobox",{name:"Provider for automatic pictures",exact:true}),imageId);
  await expect(unsupported).toBeHidden();
  await save.click();
  await expect(save).toBeDisabled();
  expect(writes.at(-1)).toMatchObject({path:"/campaigns/"+a+"/illustration-config",body:{referencePhotos:true,providerProfileId:imageId}});

  await page.route("**/campaigns/"+a+"/illustration-config",route=>route.fulfill({json:{...fixture.illustrationConfig,providerProfileId:imageId,referencePhotos:true,referencePhotoProblem:"refused"}}));
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:900});
    await page.reload();
    await expect(portraits).toBeChecked();
    const problem = page.getByText("The last picture was made without portraits, because the image provider did not accept them.");
    await problem.scrollIntoViewIfNeeded();
    await expect(problem).toBeVisible();
    expect(await fits(page)).toBe(true);
    await captureEvidence(page,{path:info.outputPath(`portraits-${width}.png`),animations:"disabled"});
  }
});

test("automatic pictures have a provider of their own, and its models are asked for only on request", async ({page}) => {
  const {writes} = await setup(page);
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[
    {...profileRow,id:imageId,name:"House image",providerRole:"image"}, {...profileRow,id:secondImage,isDefault:false,name:"Segment art",providerRole:"image"}
  ]}}));
  const inventories: string[] = [];
  await page.route("**/api/v1/providers/*/models*",route=>{inventories.push(new URL(route.request().url()).pathname);return route.fulfill({json:{models:[{id:"image-model",displayName:"Image model"}]}});});
  await page.goto(url(a,"illustrations"));
  const automatic = page.getByRole("combobox",{name:"Provider for automatic pictures",exact:true}), campaign = page.getByRole("combobox",{name:"Image provider",exact:true}), save = page.getByRole("button",{name:"Save picture settings"});
  await expect(automatic).toHaveValue("None");
  expect(inventories).toEqual([]);
  await page.getByRole("button",{name:"Load image models"}).click();
  const offered = page.getByRole("combobox",{name:"Offered image models",exact:true});
  await chooseOption(offered,"image-model");
  await expect(page.getByLabel("Image model",{exact:true})).toHaveValue("image-model");
  expect(inventories).toEqual([`/api/v1/providers/${imageId}/models`]);
  await chooseOption(automatic,secondImage);
  // What one provider offers says nothing about another one.
  await expect(offered).toBeHidden();
  await save.click();
  await expect(page.getByRole("status").filter({hasText:"Picture settings saved."})).toBeVisible();
  expect(writes[0]).toMatchObject({path:"/campaigns/"+a+"/illustration-config",body:{providerProfileId:secondImage,model:"image-model",refinementPrompt:fixture.illustrationConfig.refinementPrompt}});
  expect(writes[0]!.body).not.toHaveProperty("imageProviderProfileId");
  await chooseOption(campaign,imageId);
  await page.getByRole("button",{name:"Save image provider"}).click();
  await expect(page.getByRole("status").filter({hasText:"Image provider saved."})).toBeVisible();
  expect(writes[1]).toEqual({path:"/campaigns/"+a,body:{imageProviderProfileId:imageId}});
  expect(await chosenValue(automatic)).toBe(secondImage);
  await chooseOption(automatic,"");
  await chooseOption(page.getByRole("combobox",{name:"Automatic pictures",exact:true}),"generate_only");
  await save.click();
  await expect(page.getByRole("status").filter({hasText:"Choose a provider for automatic pictures first."})).toBeVisible();
  expect(writes).toHaveLength(2);
});

test("keeps what was typed when the server refuses it", async ({page}) => {
  const {writes} = await setup(page);
  await page.route("**/campaigns/"+a+"/illustration-config",route=>route.request().method()==="PUT"
    ? route.fulfill({status:403,json:{message:"Permission denied"}}) : route.fallback());
  await page.goto(url(a,"illustrations"));
  const style = page.getByLabel("Art style",{exact:true}), save = page.getByRole("button",{name:"Save picture settings"});
  await style.fill("Denied draft");
  await save.click();
  await expect(page.getByRole("status").filter({hasText:"Permission denied"})).toBeVisible();
  await expect(style).toHaveValue("Denied draft");
  await expect(save).toBeEnabled();
  expect(writes).toEqual([]);
});

test("a new play mode names the turn, the mode and the state it was chosen for, and stays after a conflict", async ({page}) => {
  const {writes} = await setup(page);
  await page.goto(url(a,"story"));
  const mode = page.getByRole("combobox",{name:"Play Mode",exact:true}), save = page.getByRole("button",{name:"Save story behavior"});
  await expect(page.locator('wa-select[label="Play Mode"]')).toContainText("Play Mode can't change after the first turn. Action only and Flexible can still be switched.");
  await expect(page.locator('wa-select[label="Play Mode"] wa-option[value=flexible_scene]')).toHaveAttribute("disabled","");
  await chooseOption(mode,"flexible_action");
  await save.click();
  await expect(save).toBeDisabled();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0]?.body).toEqual({turnControlStyle:"flexible_action",expectedTurnControlStyle:"action_only",expectedActiveTurnNumber:1,expectedStateRevision:4});
  await page.route("**/campaigns/"+a,route=>route.fulfill({status:409,json:{message:"Campaign changed."}}));
  await chooseOption(mode,"action_only");
  await save.click();
  await expect(page.getByRole("status").filter({hasText:"Campaign changed"})).toBeVisible();
  expect(await chosenValue(mode)).toBe("action_only");
  await expect(save).toBeEnabled();
});

/** The Chronicle section of a campaign with these saved settings. A save answers with a job that is finished at once. */
async function openChronicle(page: Page, saved: Record<string, unknown>, providers: object[]) {
  const {writes} = await setup(page), stored = {value:saved};
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers}}));
  await page.route("**/api/v1/jobs/*",route=>route.fulfill({json:{id:b,status:"completed",progress:{embedded:2,total:2}}}));
  await page.route("**/campaigns/"+a+"/memory/embedding-config",route=>{
    if (route.request().method() === "GET") return route.fulfill({json:stored.value});
    stored.value = route.request().postDataJSON();
    return route.fulfill({json:{...stored.value,jobId:b}});
  });
  await page.goto(url(a,"chronicle"));
  const form = page.locator("form").filter({has:page.getByRole("heading",{name:"Semantic Retrieval",exact:true})});
  return {writes, stored, form, provider:page.getByRole("combobox",{name:"Embedding provider",exact:true}), model:page.getByLabel("Embedding model",{exact:true}), save:page.getByRole("button",{name:"Save and index"}), saves:page.getByText("Semantic Retrieval saved. Indexing started.")};
}

test("saves how the Chronicle is searched, and follows the indexing", async ({page}) => {
  const {writes,stored,save,saves} = await openChronicle(page, config, []);
  await page.getByText("Indexing details").click();
  await page.getByLabel("Query prefix").fill("question:");
  await chooseOption(page.getByRole("combobox",{name:"Production implementation",exact:true}),"chunked_hybrid");
  await save.click();
  await expect(saves).toBeVisible();
  await expect(page.locator("#campaign-message")).toHaveText("Indexing is finished · 2 of 2 memories.");
  expect(stored.value).toMatchObject({queryPrefix:"question:",retrievalImplementation:"chunked_hybrid",model:"fixture",enabled:false});
  expect(writes).toEqual([]);
});

test("a saved text provider embeds nothing until an embedding provider and model are saved", async ({page}) => {
  const embeddingId = "44444444-4444-4444-8444-444444444443", inventories: string[] = [];
  const {stored,form,provider,model,save,saves} = await openChronicle(page, {...config,enabled:true,providerProfileId:textId,model:"old-text-model"},
    [{...profileRow,id:textId,name:"Story",providerRole:"text"},{...profileRow,id:embeddingId,name:"Chronicle",providerRole:"embedding"}]);
  await page.route("**/api/v1/providers/*/models*",route=>{
    inventories.push(route.request().url());
    return route.fulfill({json:{models:[{id:"vector-model",displayName:"Vector model"}]}});
  });
  const inventory = page.getByRole("button",{name:"Load embedding models"}), warning = page.getByText(/The Chronicle is searched by words only for now/);
  await expect(warning).toBeVisible();
  expect(await chosenValue(provider)).toBe("");
  await expect(provider).toHaveAttribute("placeholder","Story (cannot be used here)");
  await expect(inventory).toBeDisabled();
  await captureEvidence(form, {path:`test-results/review-assets/settings-panel/embedding-warning.png`});
  await chooseOption(provider,embeddingId);
  await expect(model).toHaveValue("fixture");
  await model.fill("");
  await inventory.click();
  await expect(page.locator('wa-select[label="Offered embedding models"] wa-option')).toHaveCount(2);
  expect(inventories).toHaveLength(1);
  expect(inventories[0]).toContain("/providers/"+embeddingId+"/models");
  await save.click();
  await expect(page.getByText("Choose an embedding model.")).toBeVisible();
  expect(stored.value.providerProfileId).toBe(textId);
  await chooseOption(page.getByRole("combobox",{name:"Offered embedding models",exact:true}),"vector-model");
  await save.click();
  await expect(saves).toBeVisible();
  await expect(warning).toBeHidden();
  expect(stored.value).toMatchObject({enabled:true,providerProfileId:embeddingId,model:"vector-model"});
  await page.reload();
  await expect(provider).toHaveValue("Chronicle (default)");
  await expect(model).toHaveValue("vector-model");
  await expect(warning).toBeHidden();
  await captureEvidence(form, {path:`test-results/review-assets/settings-panel/embedding-saved.png`});
});

test("offers the provider's current embedding model when the campaign has a different one", async ({page}) => {
  const [first,second,third] = [1,2,3].map(n=>`44444444-4444-4444-8444-44444444445${n}`) as [string,string,string];
  const current = "text-embedding-qwen3-embedding-8b-with-a-long-local-file-name-q8_0";
  const {stored,form,provider,model,save,saves} = await openChronicle(page, {...config,enabled:true,providerProfileId:first,model:"old-model"}, [
    {...profileRow,id:first,name:"Chronicle",providerRole:"embedding",defaultModel:current},
    {...profileRow,id:second,name:"Backup",providerRole:"embedding",defaultModel:"backup-model",isDefault:false},
    {...profileRow,id:third,name:"No model",providerRole:"embedding",defaultModel:"",isDefault:false}
  ]);
  const notice = page.getByText(/This campaign has a different one/), use = page.getByRole("button",{name:"Use this model"});
  await expect(model).toHaveValue("old-model");
  await expect(notice).toBeVisible();
  await expect(save).toBeDisabled();
  await captureEvidence(form, {path:`test-results/review-assets/settings-panel/embedding-model-differs.png`});
  await page.setViewportSize({width:390,height:900});
  await expect(use).toBeVisible();
  expect(await fits(page)).toBe(true);
  await captureEvidence(form, {path:`test-results/review-assets/settings-panel/embedding-model-differs-mobile.png`});

  await chooseOption(provider,second);
  await expect(model).toHaveValue("backup-model");
  await expect(notice).toBeHidden();
  await chooseOption(provider,third);
  await expect(model).toHaveValue("");
  await expect(notice).toBeHidden();

  await chooseOption(provider,first);
  await model.fill("another-model");
  await use.click();
  await expect(model).toHaveValue(current);
  await expect(model).toBeFocused();
  await expect(notice).toBeHidden();
  await save.click();
  await expect(saves).toBeVisible();
  expect(stored.value).toMatchObject({enabled:true,providerProfileId:first,model:current});
});

test("until it is saved once, the number of pictures follows the provider, and other changes stay", async ({page}) => {
  const {writes} = await setup(page), [two,one] = [imageId,secondImage];
  await page.route("**/api/v1/providers",route=>route.fulfill({json:{providers:[[two,2],[one,1]].map(([id,count])=>({...profileRow,id,providerRole:"image",name:`Makes ${count}`,isDefault:false,configuration:{defaultImageCount:count}}))}}));
  await page.route("**/api/v1/campaigns/"+a+"/illustration-config",route=>route.request().method() === "GET"
    ? route.fulfill({json:{...fixture.illustrationConfig,updatedAt:null,providerProfileId:null,imagesPerSegment:1}}) : route.fallback());
  await page.route("**/api/v1/providers/*/models*",route=>route.fulfill({json:{models:[{id:"old-model",displayName:"Old model"}]}}));
  await page.goto(url(a,"illustrations"));
  const images = page.getByRole("combobox",{name:"Image provider",exact:true}), saveImages = page.getByRole("button",{name:"Save image provider"}), saveRest = page.getByRole("button",{name:"Save picture settings"});
  const inventory = page.getByRole("button",{name:"Load image models"}), offered = page.locator('wa-select[label="Offered image models"]'), count = page.getByLabel("Pictures per segment");
  await page.getByText("Size, quality and prompt").click();
  await expect(inventory).toBeDisabled();
  await page.getByLabel("Art style",{exact:true}).fill("Draft ink");
  await chooseOption(images,two);
  await saveImages.click();
  await expect(inventory).toBeEnabled();
  await expect(count).toHaveValue("2");
  await expect(page.getByLabel("Art style",{exact:true})).toHaveValue("Draft ink");
  await inventory.click();
  await expect(offered).toBeVisible();
  await chooseOption(images,one);
  await saveImages.click();
  await expect(offered).toBeHidden();
  await expect(count).toHaveValue("1");
  await saveRest.click();
  await expect.poll(()=>writes.length).toBe(3);
  await chooseOption(images,two);
  await saveImages.click();
  await expect(saveImages).toBeDisabled();
  await expect(count).toHaveValue("1");
  await expect(saveRest).toBeDisabled();
});

for (const source of ["automatic", "campaign"] as const) {
  test(`a provider that was turned off is not replaced by another one: ${source} pictures`, async ({page}) => {
    await setup(page);
    const retired = imageId, usual = secondImage, requested: string[] = [];
    await page.route("**/api/v1/providers", route => route.fulfill({json:{providers:[
      {...profileRow,id:retired,name:"Retired image profile",providerRole:"image",enabled:false,isDefault:false},
      {...profileRow,id:usual,name:"Owner default",providerRole:"image",configuration:{defaultImageCount:2}}
    ]}}));
    await page.route("**/api/v1/campaigns", route => route.fulfill({json:{campaigns:[{...rows[0],imageProviderProfileId:source === "campaign" ? retired : usual}]}}));
    await page.route("**/campaigns/"+a+"/illustration-config", route => route.fulfill({json:{
      ...fixture.illustrationConfig,providerProfileId:source === "automatic" ? retired : null,updatedAt:source === "automatic" ? fixture.illustrationConfig.updatedAt : null,imagesPerSegment:1
    }}));
    await page.route("**/api/v1/providers/*/models*", route => {
      requested.push(new URL(route.request().url()).pathname);
      return route.fulfill({json:{models:[{id:"owner-model",displayName:"Owner model"}]}});
    });
    await page.goto(url(a,"illustrations"));
    const selected = page.getByRole("combobox",{name:source === "automatic" ? "Provider for automatic pictures" : "Image provider",exact:true}), inventory = page.getByRole("button",{name:"Load image models"}), count = page.getByLabel("Pictures per segment");
    await page.getByText("Size, quality and prompt").click();
    await expect(selected).toHaveValue("Retired image profile (turned off)");
    await expect(inventory).toBeDisabled();
    await expect(count).toHaveValue("1");
    await chooseOption(selected,"");
    if (source === "campaign") await page.getByRole("button",{name:"Save image provider"}).click();
    await expect(inventory).toBeEnabled();
    await expect(count).toHaveValue(source === "automatic" ? "1" : "2");
    await inventory.click();
    await expect(page.locator('wa-select[label="Offered image models"]')).toBeVisible();
    expect(requested).toEqual(["/api/v1/providers/"+usual+"/models"]);
  });
}
