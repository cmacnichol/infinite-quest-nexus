import { writeCampaignSettings } from "../../packages/client-web/src/campaign-settings-writes.js";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderPlayModeSelect } from "../../apps/web/src/play-mode-select.js";
import { PLAY_MODE_LOCKED_NOTE } from "../../packages/client-core/src/play-mode.js";
import { campaignCharacterProfileUpdateSchema } from "../../packages/contracts/src/world-library.js";
import { createLegacySectionLoader } from "../../apps/web/src/legacy-section-loader.js";

const storyHtml = readFileSync("apps/web/public/story.html", "utf8");
const storyScript = readFileSync("apps/web/src/story.js", "utf8");
const managementSourceHtml = readFileSync("apps/web/public/index.html", "utf8");
const { document: mountedDocument } = parseHTML(managementSourceHtml);
renderCharacterEditor(mountedDocument.querySelector("#characterDialog")!, null, {});
const managementHtml = mountedDocument.toString();
const managementScript = readFileSync("apps/web/src/nexus.js", "utf8");
const providerHtml = readFileSync("apps/web-next/src/settings/provider-editor.html", "utf8");
const providerScript = readFileSync("apps/web-next/src/settings/provider-editor.js", "utf8");
const promptHtml = readFileSync("apps/web-next/src/settings/prompt-editor.html", "utf8");
const promptScript = readFileSync("apps/web-next/src/settings/prompt-editor.js", "utf8");
const splitEditorFunctions = [managementScript, providerScript, promptScript].map(source => source.replace(/^  /gm, "")).join("\n");
const managementCss = readFileSync("apps/web/public/nexus.css", "utf8");
const { document: managementDocument } = parseHTML(managementHtml);
const imageLibraryScript = readFileSync("apps/web/public/image-library-browser.js", "utf8");

/** Stands in for the mounted world character editor (apps/web/src/character-editor/world-character-editor.ts). */
const worldEditorStub = { fields: () => ({ campaignUse: "playable", startingCastDefault: true, alwaysInContext: false }), refresh() {}, reveal() {}, setDisabled() {} };

function managementFunction<T extends (...args: never[]) => unknown>(name: string): T {
  const start = managementScript.indexOf(`function ${name}(`);
  const end = managementScript.indexOf("\nfunction ", start + 1);
  if (start < 0 || end < 0) throw new Error(`Unable to locate management function ${name}.`);
  return Function(`${managementScript.slice(start, end)}; return ${name};`)() as T;
}

function managementFunctionWithBindings<T extends (...args: never[]) => unknown>(name: string, bindings: Record<string, unknown>): T {
  const start = managementScript.indexOf(`function ${name}(`);
  const end = managementScript.indexOf("\nfunction ", start + 1);
  if (start < 0 || end < 0) throw new Error(`Unable to locate management function ${name}.`);
  const bindingNames = Object.keys(bindings);
  return Function(...bindingNames, `${managementScript.slice(start, end)}; return ${name};`)(...Object.values(bindings)) as T;
}

function managementFunctions<T extends Record<string, (...args: never[]) => unknown>>(names: string[], bindings: Record<string, unknown>): T {
  // Play Mode rendering is shared by every campaign selection, so its helpers are always available.
  const sources = [...names, "campaignTurnControlStyle", "renderCampaignPlayMode"].map((name) => {
    const start = splitEditorFunctions.indexOf(`function ${name}(`);
    const definitionStart = splitEditorFunctions.slice(start - 6, start) === "async " ? start - 6 : start;
    const nextFunction = /\n(?:async )?function /.exec(splitEditorFunctions.slice(start + 1));
    const end = nextFunction ? start + 1 + nextFunction.index : -1;
    if (start < 0 || end < 0) throw new Error(`Unable to locate management function ${name}.`);
    return splitEditorFunctions.slice(definitionStart, end);
  });
  const resolvedBindings = {
    writeCampaignSettings,
    WORLD_PROFILE_FIELDS,
    campaignSectionLoader: { setSelection: vi.fn(), invalidate: vi.fn() },
    loadCampaignSettingsSectionForPanel: vi.fn(),
    setCampaignSettingsSectionContentVisibility: vi.fn(),
    setCampaignSettingsSectionControls: vi.fn(),
    setCampaignSettingsAvailability: vi.fn(),
    updateCampaignMigrationAvailability: vi.fn(),
    contextPreviewSequence: 0,
    setCampaignSettingsPanel: vi.fn(),
    CAMPAIGN_SETTINGS_PANEL_IDS: ["overview", "story", "illustrations", "chronicle", "usage"],
    campaignSettingsSectionLoadEpochs: new Map(),
    CAMPAIGN_SETTINGS_SELECTION_CONTROLS: [
      "campaignTitle", "campaignStatus", "campaignWorldVersion", "campaignTextProvider", "campaignTurnControlStyle", "campaignStoryLengthProfile",
      "campaignStoryContextBudgetTokens", "saveCampaign", "transferCampaign", "editCampaignCharacter", "loadCampaign", "exportCampaign", "deleteCampaign",
      "illustrationSourcePolicy", "campaignImageProvider", "illustrationModel", "illustrationSize", "illustrationAspectRatio", "illustrationQuality",
      "illustrationOutputFormat", "illustrationMaxAttempts", "illustrationMatchingScope", "illustrationConfidenceProfile", "illustrationRepetitionWindow",
      "illustrationSegmentWordCount", "illustrationImagesPerSegment", "illustrationSegmentPromptMode", "openIllustrationPromptEditor",
      "illustrationArtStyle", "illustrationNegativePrompt", "embeddingEnabled",
      "embeddingRetrievalImplementation", "embeddingRetrievalShadowEnabled", "embeddingProvider", "discoverEmbeddingModels", "embeddingModel",
      "embeddingDocumentPrefix", "embeddingQueryPrefix", "embeddingBatchSize", "budgetTokens", "compression", "memoryQuery"
    ],
    renderCampaignStoryMemorySettings: vi.fn(),
    renderCampaignCharacterTracking: vi.fn(),
    campaignCharacterTrackingStatus: undefined,
    renderPlayModeSelect,
    PLAY_MODE_LOCKED_NOTE,
    ...bindings
  };
  const bindingNames = Object.keys(resolvedBindings);
  return Function(...bindingNames, `${sources.join("\n")}; return { ${names.join(", ")} };`)(...Object.values(resolvedBindings)) as T;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("Nexus management UI contracts", () => {
  it("keeps the Story Memory group together and places Character tracking after it", () => {
    const ids = [...managementDocument.querySelectorAll("#campaignStoryMemoryLevel, #campaignContinuityReviewEnabled, #campaignStoryMemoryStatus, #campaignCharacterTracking, #campaignCharacterTrackingHelp, #campaignCharacterTrackingStatus")].map(element => element.id);
    expect(ids).toEqual(["campaignStoryMemoryLevel", "campaignContinuityReviewEnabled", "campaignStoryMemoryStatus", "campaignCharacterTracking", "campaignCharacterTrackingHelp", "campaignCharacterTrackingStatus"]);
  });

  it("keeps text model and preset selection in settings rather than individual turns", () => {
    expect(storyScript).not.toContain("turnTextSelectionPanel");
    expect(storyScript).not.toContain("storyTextSelectionRequest");
    expect(providerHtml).toContain('id="providerSelectionPreset"');
    expect(providerHtml).toContain('id="providerDefaultModel"');
  });
  it("ignores an old campaign world response after another campaign is selected", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const originalPreviewPlaceholder = (elements.contextPreview as HTMLElement).textContent;
    for (const select of document.querySelectorAll("select")) {
      Object.defineProperty(select, "value", { value: "", writable: true, configurable: true });
    }
    let resolveOldWorld!: (world: unknown) => void;
    const oldWorld = new Promise((resolve) => { resolveOldWorld = resolve; });
    let resolveCurrentWorld!: (world: unknown) => void;
    const currentWorld = new Promise((resolve) => { resolveCurrentWorld = resolve; });
    const worldAId = "11111111-1111-4111-8111-111111111111";
    const worldBId = "11111111-1111-4111-8111-111111111112";
    const UUID_ROUTE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
    const managementSelectionHash = managementFunctionWithBindings<(view: string, kind: string, id: string) => string>("managementSelectionHash", { UUID_ROUTE_PATTERN });
    const managementSelectionErrorIsCurrent = managementFunctionWithBindings<(view: string) => boolean>("managementSelectionErrorIsCurrent", {
      managementSelectionErrorIntent: null, managementNavigationIntent: 0, acceptedManagementRoute: null
    });
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("/state")) return { activeTurnNumber: 1, revision: 2 };
      if (path === `/api/v1/worlds/${worldAId}`) return oldWorld;
      return currentWorld;
    });
    const functions = managementFunctions<{ selectCampaign: (campaign: Record<string, unknown>) => Promise<void> }>(["selectCampaign", "clearContextPreviewPresentation", "normalizedTurnControlStyle"], {
      elements, document, api, selectedCampaign: null, campaignSelectionRequest: 0,
      dashboardWorkflowErrors: new Map(),
      UUID_ROUTE_PATTERN,
      managementSelectionHash,
      managementSelectionErrorIsCurrent,
      canLeaveCampaignEditor: async () => true,
      campaignSettingsSnapshot: () => ({}),
      campaignEditGuard: { reset: () => undefined },
      renderCampaignSaveFeedback: () => undefined,
      activeCampaignSettingsPanel: "story",
      Option: function(label: string, value: string) {
        const option = document.createElement("option");
        option.textContent = label;
        option.value = value;
        return option;
      },
      updateStoryViewLink: () => undefined,
      setCampaignSettingsAvailability: () => undefined,
      applyStoryProviderContextBudget: () => undefined,
      populateEmbeddingProviderSelect: () => undefined,
      setCampaignSettingsPanel: () => undefined,
      campaignMessage: () => undefined,
      refreshCampaignMemoryMetrics: async () => ({}),
      refreshCampaignCostSummary: async () => undefined,
      loadEmbeddingConfig: async () => undefined,
      loadIllustrationConfig: async () => undefined,
      loadLatestImageJob: async () => undefined,
      previewContext: async () => undefined,
      loadCampaignStoryMemory: () => undefined
    });
    const campaign = (suffix: string) => ({ id: `campaign-${suffix}`, title: `Campaign ${suffix}`, status: "active", worldId: suffix === "a" ? worldAId : worldBId, worldVersionId: `version-${suffix}`, worldVersionNumber: 1, turnControlStyle: "flexible_scene" });
    const firstSelection = functions.selectCampaign(campaign("a"));
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(`/api/v1/worlds/${worldAId}`));
    (elements.contextSummary as HTMLElement).textContent = "A_PRIVATE_CONTEXT_CANARY";
    (elements.contextSummary as HTMLElement).classList.remove("hidden");
    (elements.contextPreview as HTMLElement).textContent = "A_PRIVATE_CONTEXT_CANARY";
    const currentSelection = functions.selectCampaign(campaign("b"));
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(`/api/v1/worlds/${worldBId}`));
    expect((elements.campaignWorldVersion as HTMLSelectElement).disabled).toBe(true);
    expect((elements.migrateCampaign as HTMLButtonElement).disabled).toBe(true);
    expect((elements.contextSummary as HTMLElement).classList.contains("hidden")).toBe(true);
    expect((elements.contextSummary as HTMLElement).textContent).toBe("");
    expect((elements.contextPreview as HTMLElement).textContent).toBe(originalPreviewPlaceholder);
    resolveOldWorld({ versions: [{ id: "version-a", versionNumber: 1 }] });
    await firstSelection;
    expect((elements.campaignWorldVersion as HTMLSelectElement).disabled).toBe(true);
    resolveCurrentWorld({ versions: [{ id: "version-b", versionNumber: 2 }] });
    await currentSelection;
    expect((elements.campaignTitle as HTMLInputElement).value).toBe("Campaign b");
    expect((elements.campaignWorldLink as HTMLAnchorElement).getAttribute("href")).toBe(`#world-library?worldId=${worldBId}`);
    expect([...elements.campaignWorldVersion!.querySelectorAll("option")].map((option) => option.value)).toEqual(["version-b"]);
  });

  it("restores the current campaign controls when the next campaign core read fails", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const campaignTitle = elements.campaignTitle as HTMLInputElement;
    campaignTitle.value = "Campaign A remains selected";
    campaignTitle.disabled = true;
    const currentCampaign = { id: "campaign-a", title: "Campaign A" };
    const setAvailability = vi.fn();
    const selectCampaign = managementFunctions<{ selectCampaign: (campaign: Record<string, unknown>) => Promise<void> }>([
      "selectCampaign",
      "clearContextPreviewPresentation",
      "setCampaignSettingsSectionContentVisibility",
      "normalizedTurnControlStyle"
    ], {
      elements,
      document,
      selectedCampaign: currentCampaign,
      selectedCampaignIsExplicit: true,
      campaignSelectionRequest: 2,
      campaignCoreReady: true,
      activeCampaignSettingsPanel: "chronicle",
      campaignSectionLoader: { setSelection: vi.fn() },
      api: async (path: string) => {
        if (path.endsWith("/state")) throw new Error("Campaign B core state unavailable.");
        throw new Error(`Unexpected core request: ${path}`);
      },
      setCampaignSettingsAvailability: setAvailability,
      setCampaignSettingsPanel: vi.fn(),
      managementSelectionErrorIsCurrent: () => false,
      canLeaveCampaignEditor: async () => true,
      campaignSettingsSnapshot: () => ({}),
      campaignEditGuard: { reset: vi.fn() },
      renderCampaignSaveFeedback: vi.fn(),
      updateStoryViewLink: vi.fn(),
      applyStoryProviderContextBudget: vi.fn(),
      populateEmbeddingProviderSelect: vi.fn(),
      campaignMessage: vi.fn()
    });

    await expect(selectCampaign.selectCampaign({
      id: "campaign-b",
      title: "Campaign B",
      status: "active",
      worldId: "world-b",
      worldVersionId: "version-b",
      worldVersionNumber: 1,
      turnControlStyle: "flexible_scene"
    })).rejects.toThrow("Campaign B core state unavailable.");

    expect(campaignTitle.value).toBe("Campaign A remains selected");
    expect(campaignTitle.disabled).toBe(false);
    expect(setAvailability).toHaveBeenCalledWith(true);
    expect((elements.memoryTitle as HTMLElement).textContent).not.toBe("Campaign B");
  });

  it("unifies portable formats under Data Transfer without breaking legacy import deep links", () => {
    expect(managementHtml).toContain('id="navDataTransfer" href="#data-transfer"');
    expect(managementHtml).toContain('<strong>Data Transfer</strong>');
    expect(managementHtml).toContain('id="data-transfer"');
    expect(managementHtml).toContain('id="imports"');
    expect(managementHtml).toContain("System Archive");
    expect(managementHtml).toContain("World &amp; Campaign Archives");
    expect(managementHtml).toContain("Legacy &amp; External Imports");
    expect(managementHtml).toContain("Readable Story Exports");
    const parseManagementRoute = managementFunctionWithBindings<((hash: string) => { view: string; routeName: string; selection: unknown; selectionError: string })>("parseManagementRoute", {
      UUID_ROUTE_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
    });
    const worldId = "ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF";
    expect(parseManagementRoute(`#world-library?worldId=${worldId}`)).toMatchObject({
      view: "worlds", routeName: "#world-library", selection: { kind: "world", id: worldId.toLowerCase() }, selectionError: ""
    });
    expect(parseManagementRoute("#imports")).toMatchObject({ view: "data-transfer", routeName: "#imports", selection: null, selectionError: "" });
    expect(parseManagementRoute("#world-library?worldId=world-a")).toMatchObject({ view: "worlds", selection: null, selectionError: expect.stringContaining("valid world ID") });
    expect(managementScript).toContain("capabilities?.systemArchive === true");
    expect(managementScript).not.toContain("new JSZip");
    expect(managementHtml).not.toContain('/nexus/jszip.min.js');
  });

  it("keeps System Archive preview and confirmation server-owned in legacy Nexus", () => {
    const systemPanel = managementDocument.querySelector("#systemArchiveTransfer");
    expect(systemPanel?.querySelector('input[type="file"][accept*=".zip"]')).not.toBeNull();
    expect(systemPanel?.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
    expect(systemPanel?.textContent).toContain("Destination must be empty");
    expect(systemPanel?.textContent).toContain("provider credentials");
    expect(systemPanel?.textContent).toContain("non-cancellable");
    expect(managementScript).toContain("/api/v1/system-imports/uploads");
    expect(managementScript).toContain("/api/v1/system-imports/preview");
    expect(managementScript).toContain("acknowledgeNonCancellableBoundary: true");
    expect(managementScript).toContain("renderSystemImportReport");
    expect(managementScript).toContain("cancelSystemArchiveOperation");
    expect(managementScript).not.toMatch(/systemArchive[\s\S]{0,240}(JSZip|loadAsync|\.file\()/);
  });

  it("organizes the selected legacy campaign into five accessible settings panels", () => {
    const rail = managementDocument.querySelector("#campaignSettingsRail");
    expect(rail?.getAttribute("role")).toBe("tablist");
    expect(rail?.getAttribute("aria-orientation")).toBe("vertical");

    const expected = [
      ["campaignTabOverview", "campaignPanelOverview"],
      ["campaignTabStory", "campaignPanelStory"],
      ["campaignTabIllustrations", "campaignPanelIllustrations"],
      ["campaignTabChronicle", "campaignPanelChronicle"],
      ["campaignTabUsage", "campaignPanelUsage"]
    ] as const;

    expect([...rail!.querySelectorAll("[role=tab]")].map((tab) => tab.id)).toEqual(expected.map(([tabId]) => tabId));
    for (const [tabId, panelId] of expected) {
      const tab = managementDocument.querySelector("#" + tabId);
      const panel = managementDocument.querySelector("#" + panelId);
      expect(tab?.getAttribute("aria-controls")).toBe(panelId);
      expect(panel?.getAttribute("role")).toBe("tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(tabId);
      if (panelId !== "campaignPanelOverview") {
        const sectionBodies = [...panel!.querySelectorAll(`[data-campaign-section-body="${panelId.slice("campaignPanel".length).toLowerCase()}"]`)];
        expect(sectionBodies.length).toBeGreaterThan(0);
        expect(sectionBodies.every((body) => panel!.contains(body))).toBe(true);
        if (panelId === "campaignPanelChronicle") {
          expect(sectionBodies.every((body) => body.parentElement?.id === "campaignContextSection")).toBe(true);
        } else {
          expect(sectionBodies[0]?.parentElement).toBe(panel);
        }
      }
    }

    expect(managementDocument.querySelector("#campaignTabOverview")?.getAttribute("aria-selected")).toBe("true");
    expect(managementDocument.querySelector("#campaignPanelOverview")?.hasAttribute("hidden")).toBe(false);
    for (const panelId of expected.slice(1).map(([, panelId]) => panelId)) {
      expect(managementDocument.querySelector("#" + panelId)?.hasAttribute("hidden")).toBe(true);
    }
  });

  it("hides and restores only the owned section body while preserving conditional child visibility", () => {
    const setSectionContentVisibility = managementFunctionWithBindings<(panelId: string, visible: boolean) => void>("setCampaignSettingsSectionContentVisibility", {
      document: managementDocument
    });
    const body = managementDocument.querySelector<HTMLElement>('[data-campaign-section-body="usage"]')!;
    const conditionalCostSection = managementDocument.querySelector<HTMLElement>("#campaignCostSection")!;
    expect(managementCss).toContain(".campaign-settings-content [data-campaign-section-body].hidden { display: none !important; }");
    expect(conditionalCostSection.classList.contains("hidden")).toBe(true);

    setSectionContentVisibility("usage", false);
    expect(body.classList.contains("hidden")).toBe(true);
    setSectionContentVisibility("usage", true);

    expect(body.classList.contains("hidden")).toBe(false);
    expect(conditionalCostSection.classList.contains("hidden")).toBe(true);
  });

  it("hides and restores every separately gated Chronicle body together", () => {
    const setSectionContentVisibility = managementFunctionWithBindings<(panelId: string, visible: boolean) => void>("setCampaignSettingsSectionContentVisibility", {
      document: managementDocument
    });
    const bodies = [...managementDocument.querySelectorAll<HTMLElement>('[data-campaign-section-body="chronicle"]')];
    expect(bodies).toHaveLength(2);

    setSectionContentVisibility("chronicle", false);
    expect(bodies.every((body) => body.classList.contains("hidden"))).toBe(true);
    setSectionContentVisibility("chronicle", true);
    expect(bodies.every((body) => !body.classList.contains("hidden"))).toBe(true);
  });

  it("loads only core campaign dependencies during Overview selection", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    for (const select of document.querySelectorAll("select")) {
      Object.defineProperty(select, "value", { value: "", writable: true, configurable: true });
    }
    const campaignId = "11111111-1111-4111-8111-111111111111";
    const worldId = "22222222-2222-4222-8222-222222222222";
    const versionId = "33333333-3333-4333-8333-333333333333";
    const api = vi.fn(async (path: string) => {
      if (path === `/api/v1/campaigns/${campaignId}/state`) return { activeTurnNumber: 4, revision: 9 };
      if (path === `/api/v1/worlds/${worldId}`) return { versions: [{ id: versionId, versionNumber: 1 }] };
      throw new Error(`Unexpected core request: ${path}`);
    });
    const loadCampaignStoryMemory = vi.fn();
    const refreshCampaignMemoryMetrics = vi.fn(async () => ({}));
    const refreshCampaignCostSummary = vi.fn(async () => undefined);
    const loadEmbeddingConfig = vi.fn(async () => undefined);
    const loadIllustrationConfig = vi.fn(async () => undefined);
    const loadLatestImageJob = vi.fn(async () => undefined);
    const previewContext = vi.fn(async () => undefined);
    const managementSelectionErrorIsCurrent = () => false;
    const functions = managementFunctions<{
      selectCampaign: (campaign: Record<string, unknown>) => Promise<void>;
    }>(["selectCampaign", "clearContextPreviewPresentation", "setCampaignSettingsSectionContentVisibility", "normalizedTurnControlStyle"], {
      elements,
      document,
      api,
      selectedCampaign: null,
      selectedCampaignIsExplicit: false,
      campaignSelectionRequest: 0,
      campaignCoreReady: false,
      activeCampaignSettingsPanel: "overview",
      campaignSectionLoader: { setSelection: vi.fn() },
      dashboardWorkflowErrors: new Map(),
      UUID_ROUTE_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
      managementSelectionHash: (_view: string, _kind: string, id: string) => `#world-library?worldId=${id}`,
      managementSelectionErrorIsCurrent,
      canLeaveCampaignEditor: async () => true,
      campaignSettingsSnapshot: () => ({}),
      campaignEditGuard: { reset: () => undefined },
      renderCampaignSaveFeedback: () => undefined,
      Option: function(label: string, value: string) {
        const option = document.createElement("option");
        option.textContent = label;
        option.value = value;
        return option;
      },
      loadCampaignStoryMemory,
      updateStoryViewLink: () => undefined,
      applyStoryProviderContextBudget: () => undefined,
      populateEmbeddingProviderSelect: () => undefined,
      campaignMessage: () => undefined,
      refreshCampaignMemoryMetrics,
      refreshCampaignCostSummary,
      loadEmbeddingConfig,
      loadIllustrationConfig,
      loadLatestImageJob,
      previewContext
    });

    await functions.selectCampaign({
      id: campaignId,
      title: "Core-ready campaign",
      status: "active",
      worldId,
      worldTitle: "Fixture World",
      worldVersionId: versionId,
      worldVersionNumber: 1,
      textProviderProfileId: "44444444-4444-4444-8444-444444444444",
      turnControlStyle: "flexible_scene",
      storyLengthProfile: "extended",
      storyContextBudgetTokens: 64_000
    });

    expect(api.mock.calls.map(([path]) => path)).toEqual([
      `/api/v1/campaigns/${campaignId}/state`,
      `/api/v1/worlds/${worldId}`
    ]);
    expect((elements.campaignTitle as HTMLInputElement).value).toBe("Core-ready campaign");
    expect((elements.campaignTextProvider as HTMLSelectElement).value).toBe("44444444-4444-4444-8444-444444444444");
    expect((elements.campaignTurnControlStyle as HTMLSelectElement).value).toBe("flexible_scene");
    expect((elements.campaignStoryLengthProfile as HTMLSelectElement).value).toBe("extended");
    expect((elements.campaignStoryContextBudgetTokens as HTMLInputElement).value).toBe("64000");
    expect(loadCampaignStoryMemory).not.toHaveBeenCalled();
    expect(refreshCampaignMemoryMetrics).not.toHaveBeenCalled();
    expect(refreshCampaignCostSummary).not.toHaveBeenCalled();
    expect(loadEmbeddingConfig).not.toHaveBeenCalled();
    expect(loadIllustrationConfig).not.toHaveBeenCalled();
    expect(loadLatestImageJob).not.toHaveBeenCalled();
    expect(previewContext).not.toHaveBeenCalled();
  });

  it.each([
    ["chronicle", "campaignContextSection"],
    ["illustrations", "campaignIllustrationSection"]
  ] as const)("hides previously rendered %s data after a new campaign core selection", async (panelId, sectionId) => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    for (const select of document.querySelectorAll("select")) {
      Object.defineProperty(select, "value", { value: "", writable: true, configurable: true });
    }
    const previousCampaignId = "11111111-1111-4111-8111-111111111111";
    const nextCampaignId = "11111111-1111-4111-8111-111111111112";
    const worldId = "22222222-2222-4222-8222-222222222222";
    const versionId = "33333333-3333-4333-8333-333333333333";
    const previousSection = document.querySelector(`[data-campaign-section-body="${panelId}"]`) as HTMLElement;
    previousSection.classList.remove("hidden");
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("/state")) return { activeTurnNumber: 1, revision: 1 };
      if (path === `/api/v1/worlds/${worldId}`) return { versions: [{ id: versionId, versionNumber: 1 }] };
      throw new Error(`Unexpected core request: ${path}`);
    });
    const functions = managementFunctions<{
      selectCampaign: (campaign: Record<string, unknown>) => Promise<void>;
    }>(["selectCampaign", "clearContextPreviewPresentation", "setCampaignSettingsSectionContentVisibility", "normalizedTurnControlStyle"], {
      elements,
      document,
      api,
      selectedCampaign: { id: previousCampaignId, title: "Previously loaded campaign" },
      selectedCampaignIsExplicit: true,
      campaignSelectionRequest: 4,
      campaignCoreReady: true,
      activeCampaignSettingsPanel: panelId,
      CAMPAIGN_SETTINGS_PANEL_IDS: ["overview", "story", "illustrations", "chronicle", "usage"],
      campaignSectionLoader: { setSelection: vi.fn() },
      dashboardWorkflowErrors: new Map(),
      UUID_ROUTE_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
      managementSelectionHash: (_view: string, _kind: string, id: string) => `#world-library?worldId=${id}`,
      managementSelectionErrorIsCurrent: () => false,
      canLeaveCampaignEditor: async () => true,
      campaignSettingsSnapshot: () => ({}),
      campaignEditGuard: { reset: () => undefined },
      renderCampaignSaveFeedback: () => undefined,
      Option: function(label: string, value: string) {
        const option = document.createElement("option");
        option.textContent = label;
        option.value = value;
        return option;
      },
      updateStoryViewLink: () => undefined,
      applyStoryProviderContextBudget: () => undefined,
      populateEmbeddingProviderSelect: () => undefined,
      campaignMessage: () => undefined,
      setCampaignSettingsAvailability: () => undefined,
      setCampaignSettingsPanel: () => undefined
    });

    await functions.selectCampaign({
      id: nextCampaignId,
      title: "New campaign",
      status: "active",
      worldId,
      worldTitle: "Fixture World",
      worldVersionId: versionId,
      worldVersionNumber: 1,
      turnControlStyle: "flexible_scene"
    });

    expect((elements.campaignTitle as HTMLInputElement).value).toBe("New campaign");
    expect(previousSection.classList.contains("hidden")).toBe(true);
  });

  it("does not reveal section content when a completed load belongs to the prior selection", async () => {
    const pendingLoad = deferred<void>();
    const selectedCampaign = { id: "campaign-a" };
    const setContentVisibility = vi.fn();
    const setFeedback = vi.fn();
    const elements = Object.fromEntries([...managementDocument.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const loadCampaignSettingsSectionForPanel = managementFunctionWithBindings<(panelId: string) => void>("loadCampaignSettingsSectionForPanel", {
      CAMPAIGN_SETTINGS_SECTIONS: { chronicle: "chronicle" },
      CAMPAIGN_SETTINGS_SECTION_LABELS: { chronicle: "Chronicle" },
      campaignSelectionRequest: 7,
      selectedCampaign,
      campaignCoreReady: true,
      campaignSettingsSectionLoadEpochs: new Map(),
      elements,
      campaignSectionLoader: { loadSection: () => pendingLoad.promise },
      setCampaignSettingsSectionContentVisibility: setContentVisibility,
      setCampaignSettingsSectionFeedback: setFeedback
    });

    loadCampaignSettingsSectionForPanel("chronicle");
    selectedCampaign.id = "campaign-b";
    pendingLoad.resolve();
    await Promise.resolve();

    expect(setContentVisibility).not.toHaveBeenCalled();
    expect(setFeedback).toHaveBeenCalledTimes(1);
    expect(setFeedback).toHaveBeenCalledWith("chronicle", "loading", "Loading Chronicle…", 7, "campaign-a");
  });

  it("reveals coalesced section content only for the latest panel-load epoch", async () => {
    const pendingLoad = deferred<void>();
    const setContentVisibility = vi.fn();
    const setFeedback = vi.fn();
    const loadCampaignSettingsSectionForPanel = managementFunctionWithBindings<(panelId: string) => void>("loadCampaignSettingsSectionForPanel", {
      CAMPAIGN_SETTINGS_SECTIONS: { chronicle: "chronicle" },
      CAMPAIGN_SETTINGS_SECTION_LABELS: { chronicle: "Chronicle" },
      campaignSelectionRequest: 7,
      selectedCampaign: { id: "campaign-a" },
      campaignCoreReady: true,
      campaignSettingsSectionLoadEpochs: new Map(),
      elements: Object.fromEntries([...managementDocument.querySelectorAll("[id]")].map((element) => [element.id, element])),
      campaignSectionLoader: { loadSection: () => pendingLoad.promise },
      setCampaignSettingsSectionContentVisibility: setContentVisibility,
      setCampaignSettingsSectionFeedback: setFeedback
    });

    loadCampaignSettingsSectionForPanel("chronicle");
    loadCampaignSettingsSectionForPanel("chronicle");
    pendingLoad.resolve();
    await Promise.resolve();

    expect(setContentVisibility).toHaveBeenCalledTimes(1);
    expect(setContentVisibility).toHaveBeenCalledWith("chronicle", true);
    expect(setFeedback).toHaveBeenCalledTimes(3);
    expect(setFeedback).toHaveBeenLastCalledWith("chronicle", "success", "", 7, "campaign-a");
  });

  it.each(["late success", "late failure"] as const)("does not apply a %s Story Memory read after a successful save invalidates it", async (lateOutcome) => {
    const { document } = parseHTML(managementHtml);
    const campaignId = "11111111-1111-4111-8111-111111111111";
    const oldSettings = { level: "standard", reviewMode: "observe", availableLevels: ["off", "standard", "enhanced", "max"] };
    const savedSettings = { level: "enhanced", reviewMode: "observe", availableLevels: ["off", "standard", "enhanced", "max"] };
    const staleSettings = { level: "max", reviewMode: "enforce", availableLevels: ["off", "standard", "enhanced", "max"] };
    const oldRead = deferred<typeof staleSettings>();
    const pendingSave = deferred<typeof savedSettings>();
    const elements = {
      campaignStoryMemoryLevel: { value: "enhanced" },
      campaignContinuityReviewEnabled: { checked: false }
    };
    const renderCampaignStoryMemorySettings = vi.fn((settings: typeof oldSettings | null, options?: { draftLevel?: string }) => {
      if (settings) elements.campaignStoryMemoryLevel.value = options?.draftLevel || settings.level;
    });
    const api = vi.fn(async (_path: string, options?: { method?: string }) => options?.method === "PUT" ? pendingSave.promise : oldRead.promise);
    type Functions = {
      loadCampaignStoryMemory: (id: string, epoch: number, signal: AbortSignal) => Promise<unknown>;
      saveCampaignStoryMemory: () => Promise<void>;
      campaignSettingsSectionFeedback: (panelId: string) => HTMLElement | null;
      setCampaignSettingsSectionFeedback: (panelId: string, status: string, message: string, epoch: number, id: string) => void;
    };
    let functions: Functions;
    const campaignSectionLoader = createLegacySectionLoader({
      loadSection: ({ signal }) => functions.loadCampaignStoryMemory(campaignId, 1, signal)
    });
    functions = managementFunctions<Functions>(["loadCampaignStoryMemory", "saveCampaignStoryMemory", "campaignSettingsSectionFeedback", "setCampaignSettingsSectionFeedback"], {
      campaignSelectionRequest: 1,
      selectedCampaign: { id: campaignId },
      document,
      campaignStoryMemorySettings: oldSettings,
      campaignSectionLoader,
      STORY_MEMORY_LEVELS: ["off", "standard", "enhanced", "max"],
      elements,
      api,
      campaignMemoryApi: { update: () => pendingSave.promise },
      readCampaignStoryMemorySettings: (settings: typeof oldSettings) => settings,
      renderCampaignStoryMemorySettings,
      campaignMessage: vi.fn()
    });
    campaignSectionLoader.setSelection(campaignId, 1);

    functions.setCampaignSettingsSectionFeedback("story", "loading", "Loading Story behavior…", 1, campaignId);
    const saving = functions.saveCampaignStoryMemory();
    const sectionRead = campaignSectionLoader.loadSection("story").catch((error: unknown) => error);
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    pendingSave.resolve(savedSettings);
    await saving;
    expect(renderCampaignStoryMemorySettings).toHaveBeenCalledWith(savedSettings);
    const sectionFeedback = functions.campaignSettingsSectionFeedback("story");
    expect(sectionFeedback?.className).toBe("status hidden");
    expect(sectionFeedback?.textContent).toBe("");

    if (lateOutcome === "late success") oldRead.resolve(staleSettings);
    else oldRead.reject(new Error("stale read failed after save"));
    await oldRead.promise.catch(() => undefined);
    await Promise.resolve();
    await sectionRead;

    expect(renderCampaignStoryMemorySettings).not.toHaveBeenCalledWith(staleSettings);
    expect(renderCampaignStoryMemorySettings).toHaveBeenLastCalledWith(savedSettings);
    expect(elements.campaignStoryMemoryLevel.value).toBe("enhanced");
    expect(sectionFeedback?.className).toBe("status hidden");
    expect(sectionFeedback?.textContent).toBe("");
  });

  it("keeps a failed current Story Memory reload private and disables stale controls until retry", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const savedSettings = { level: "standard", reviewMode: "off", availableLevels: ["off", "standard", "enhanced", "max"] };
    const privateError = Object.assign(new Error("PRIVATE_STORY_MEMORY_BODY_CANARY"), { correlationId: "story-safe-789" });
    const api = vi.fn().mockRejectedValueOnce(privateError).mockResolvedValueOnce(savedSettings);
    const functions = managementFunctions<{
      loadCampaignStoryMemory: (campaignId: string, selectionEpoch: number, signal?: AbortSignal) => Promise<unknown>;
    }>([
      "readCampaignStoryMemorySettings",
      "campaignStoryMemoryDescription",
      "renderCampaignStoryMemorySettings",
      "safeWorkflowFailure",
      "loadCampaignStoryMemory"
    ], {
      elements,
      selectedCampaign: { id: "campaign-story-current" },
      campaignSelectionRequest: 12,
      campaignStoryMemorySettings: savedSettings,
      STORY_MEMORY_LEVELS: ["off", "standard", "enhanced", "max"],
      api
    });
    const status = elements.campaignStoryMemoryStatus as HTMLElement;
    const level = elements.campaignStoryMemoryLevel as HTMLSelectElement;
    const review = elements.campaignContinuityReviewEnabled as HTMLInputElement;
    Object.defineProperty(level, "value", { value: "standard", writable: true, configurable: true });
    Object.defineProperty(review, "checked", { value: false, writable: true, configurable: true });

    await expect(functions.loadCampaignStoryMemory("campaign-story-current", 12)).rejects.toBe(privateError);
    expect(status.textContent).toBe("Story Memory settings are unavailable. Reference: story-safe-789.");
    expect(status.textContent).not.toContain("PRIVATE_STORY_MEMORY_BODY_CANARY");
    expect(level.disabled).toBe(true);
    expect(review.disabled).toBe(true);

    await expect(functions.loadCampaignStoryMemory("campaign-story-current", 12)).resolves.toEqual(savedSettings);
    expect(status.textContent).toContain("Saved level: standard");
    expect(level.disabled).toBe(false);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("keeps campaign feedback visible when a non-Overview panel is active", () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const managementSelectionErrorIsCurrent = managementFunctionWithBindings<(view: string) => boolean>("managementSelectionErrorIsCurrent", {
      managementSelectionErrorIntent: null, managementNavigationIntent: 0, acceptedManagementRoute: null
    });
    const functions = managementFunctions<{
      setCampaignSettingsPanel: (panelId: string) => void;
      campaignMessage: (message: string, type?: string) => void;
    }>(["setCampaignSettingsPanel", "campaignMessage"], {
      elements,
      document,
      window: { matchMedia: () => ({ matches: false }) },
      managementSelectionErrorIsCurrent,
      dashboardWorkflowErrors: new Map(),
      CAMPAIGN_SETTINGS_PANEL_IDS: ["overview", "story", "illustrations", "chronicle", "usage"]
    });

    functions.setCampaignSettingsPanel("story");
    functions.campaignMessage("Campaign settings saved.", "success");

    const status = document.querySelector("#campaignStatusMessage");
    expect(document.querySelector<HTMLElement>("#campaignPanelOverview")?.hidden).toBe(true);
    expect(document.querySelector<HTMLElement>("#campaignPanelStory")?.hidden).toBe(false);
    expect(status?.textContent).toBe("Campaign settings saved.");
    expect(status?.classList.contains("hidden")).toBe(false);
    expect(document.querySelector("#campaignPanelOverview #campaignStatusMessage") === null).toBe(true);
    expect(document.querySelector("#campaignPanelStory #campaignStatusMessage") === null).toBe(true);
  });

  it("synchronizes settings rail orientation with its responsive layout", () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const { syncCampaignSettingsRailOrientation } = managementFunctions<{
      syncCampaignSettingsRailOrientation: (mediaQuery: { matches: boolean }) => void;
    }>(["syncCampaignSettingsRailOrientation"], { elements });
    const rail = document.querySelector("#campaignSettingsRail");

    syncCampaignSettingsRailOrientation({ matches: true });
    expect(rail?.getAttribute("aria-orientation")).toBe("horizontal");

    syncCampaignSettingsRailOrientation({ matches: false });
    expect(rail?.getAttribute("aria-orientation")).toBe("vertical");
  });

  it("adapts the legacy campaign list and settings rail before either can overflow", () => {
    expect(managementHtml).toContain('class="workspace anchor-section world-management campaign-management-workspace"');
    expect(managementCss).toContain("@media (max-width: 1180px)");
    expect(managementCss).toContain(".campaign-management-workspace { grid-template-columns: 1fr; }");
    expect(managementCss).toContain(".campaign-management-workspace .campaign-list {");
    expect(managementCss).toContain("@media (max-width: 820px)");
    expect(managementCss).toContain(".campaign-settings-shell { grid-template-columns: 1fr; }");
    expect(managementCss).toContain('.campaign-settings-rail [role="tab"] { min-width: 150px; }');
    expect(managementCss).toContain("@media (max-width: 520px)");
    expect(managementCss).toContain(".campaign-panel-fields { grid-template-columns: 1fr; }");
    const mobileCss = managementCss.slice(managementCss.indexOf("@media (max-width: 520px)"));
    const actionColumns = [...mobileCss.matchAll(/\.campaign-editor-actions\s*\{[^}]*grid-template-columns:\s*([^;]+);/g)].map((match) => {
      const columns = match[1];
      if (!columns) throw new Error("Campaign editor action columns were not captured.");
      return columns.trim();
    });
    expect(actionColumns.at(-1)).toBe("1fr");
  });

  it("keeps the single campaign export action reachable at narrow widths", () => {
    expect(managementDocument.querySelectorAll("#exportCampaign")).toHaveLength(1);
    expect(managementDocument.querySelector(".campaign-settings-rail > #exportCampaign") !== null).toBe(true);

    const narrowStart = managementCss.indexOf("@media (max-width: 820px)");
    const narrowEnd = managementCss.indexOf("@media (max-width: 520px)", narrowStart);
    const narrowCss = managementCss.slice(narrowStart, narrowEnd);
    const hidesRailButton = /\.campaign-settings-rail\s*>\s*\.button\s*\{[^}]*display:\s*none\s*;/s.test(narrowCss);
    expect(hidesRailButton).toBe(false);
  });

  it("groups every illustration control by source, segmentation, style, matching, provider, and history", () => {
    const panel = managementDocument.querySelector("#campaignPanelIllustrations")!;
    const markup = panel.innerHTML;
    const groups = [
      "illustrationSourceGroup",
      "illustrationSegmentSettings",
      "illustrationStyleSettings",
      "illustrationMatchingSettings",
      "illustrationProviderSettings",
      "illustrationHistoryGroup"
    ];
    for (const id of groups) expect(panel.querySelector("#" + id)).not.toBeNull();
    expect(groups.map((id) => markup.indexOf('id="' + id + '"'))).toEqual([...groups.map((id) => markup.indexOf('id="' + id + '"'))].sort((a, b) => a - b));

    for (const id of [
      "illustrationSourcePolicy",
      "illustrationSegmentWordCount",
      "illustrationImagesPerSegment",
      "illustrationSegmentPromptMode",
      "illustrationArtStyle",
      "illustrationNegativePrompt",
      "illustrationMatchingScope",
      "illustrationConfidenceProfile",
      "illustrationRepetitionWindow",
      "campaignImageProvider",
      "illustrationModel",
      "illustrationSize",
      "illustrationAspectRatio",
      "illustrationQuality",
      "illustrationOutputFormat",
      "illustrationMaxAttempts",
      "previewIllustrationBackfill",
      "previewIllustrationRebuild",
      "saveIllustrationConfig"
    ]) {
      expect(panel.querySelector("#" + id), id + " should stay in the Illustration panel").not.toBeNull();
    }
  });

  it("orders Chronicle health, preview, retrieval configuration, and maintenance by user task", () => {
    const panel = managementDocument.querySelector("#campaignPanelChronicle")!;
    const markup = panel.innerHTML;
    const orderedIds = [
      "chronicleHealthRegion",
      "contextForm",
      "embeddingForm",
      "embeddingProgress",
      "embeddingStatus",
      "chronicleMaintenanceRegion"
    ];
    const positions = orderedIds.map((id) => markup.indexOf('id="' + id + '"'));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    expect(panel.textContent).toContain("Preview only — does not change campaign settings.");
    expect(panel.querySelector("#advancedRetrievalSettings #embeddingRetrievalImplementation")).not.toBeNull();
    expect(panel.querySelector("#advancedRetrievalSettings #embeddingRetrievalShadowEnabled")).not.toBeNull();
    expect(panel.querySelector("#advancedRetrievalSettings #embeddingDocumentPrefix")).not.toBeNull();
    expect(panel.querySelector("#advancedRetrievalSettings #embeddingQueryPrefix")).not.toBeNull();
    expect(panel.querySelector("#advancedRetrievalSettings #embeddingBatchSize")).not.toBeNull();
    expect(panel.querySelector("#chronicleMaintenanceRegion #reindexEmbeddings")).not.toBeNull();
    expect(panel.querySelector("#chronicleMaintenanceRegion #reindexMemory")).not.toBeNull();
  });

  it("keeps context preview inputs separate from saved Semantic Retrieval settings", () => {
    expect(managementDocument.querySelector("#memoryQuery")?.closest("form")?.id).toBe("contextForm");
    const budgetTokens = managementDocument.querySelector<HTMLInputElement>("#budgetTokens");
    expect(budgetTokens?.closest("form")?.id).toBe("contextForm");
    expect(budgetTokens?.getAttribute("min")).toBe("512");
    expect(budgetTokens?.getAttribute("max")).toBe("1000000");
    expect(budgetTokens?.getAttribute("step")).toBe("1");
    const clampBudget = managementFunctionWithBindings<(value: string) => number>("clampedMemoryContextBudget", {
      MIN_MEMORY_CONTEXT_BUDGET_TOKENS: 512,
      MAX_MEMORY_CONTEXT_BUDGET_TOKENS: 1_000_000,
      DEFAULT_MEMORY_CONTEXT_BUDGET_TOKENS: 32_000
    });
    expect(clampBudget(budgetTokens?.value || "")).toBe(32_000);
    expect(clampBudget("65536")).toBe(65_536);
    expect(managementDocument.querySelector("#compression")?.closest("form")?.id).toBe("contextForm");
    expect(managementDocument.querySelector("#embeddingProvider")?.closest("form")?.id).toBe("embeddingForm");
    expect(managementDocument.querySelector("#saveEmbeddingConfig")?.closest("form")?.id).toBe("embeddingForm");
    expect(managementDocument.querySelector("#memoryQuery")?.parentElement?.textContent).toContain("Preview retrieval query");
  });

  it("keeps explicit preview controls and prior-result slots outside optional Chronicle body loading", () => {
    const chronicleBodies = [...managementDocument.querySelectorAll('[data-campaign-section-body="chronicle"]')];
    expect(chronicleBodies.length).toBeGreaterThan(0);
    for (const id of ["contextForm", "contextSummary", "contextPreview"]) {
      const node = managementDocument.querySelector(`#${id}`);
      expect(node).not.toBeNull();
      expect(chronicleBodies.some((body) => body.contains(node))).toBe(false);
    }
  });

  it("keeps current Chronicle errors private while preserving explicit retry", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const privateError = Object.assign(new Error("PRIVATE_CHRONICLE_BODY_CANARY"), { correlationId: "chronicle-safe-321" });
    const loadSection = vi.fn(() => Promise.reject(privateError));
    const functions = managementFunctions<{ loadCampaignSettingsSectionForPanel: (panelId: string) => void }>([
      "campaignSettingsSectionFeedback",
      "setCampaignSettingsSectionFeedback",
      "safeWorkflowFailure",
      "loadCampaignSettingsSectionForPanel"
    ], {
      document,
      elements,
      CAMPAIGN_SETTINGS_SECTIONS: { chronicle: "chronicle" },
      CAMPAIGN_SETTINGS_SECTION_LABELS: { chronicle: "Chronicle" },
      campaignSelectionRequest: 8,
      selectedCampaign: { id: "campaign-current" },
      campaignCoreReady: true,
      campaignSettingsSectionLoadEpochs: new Map(),
      campaignSectionLoader: { loadSection }
    });

    functions.loadCampaignSettingsSectionForPanel("chronicle");
    await vi.waitFor(() => expect(document.querySelector("[data-campaign-section-feedback='chronicle']")?.textContent).toContain("Chronicle could not be loaded"));
    const feedback = document.querySelector<HTMLElement>("[data-campaign-section-feedback='chronicle']");
    expect(feedback?.textContent).toBe("Chronicle could not be loaded. Reference: chronicle-safe-321.Retry Chronicle");
    expect(feedback?.textContent).not.toContain("PRIVATE_CHRONICLE_BODY_CANARY");
    expect(loadSection).toHaveBeenCalledTimes(1);

    feedback?.querySelector<HTMLButtonElement>("[data-action='retry-campaign-section']")?.click();
    await vi.waitFor(() => expect(loadSection).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(feedback?.textContent).toContain("Chronicle could not be loaded"));
    expect(feedback?.textContent).not.toContain("PRIVATE_CHRONICLE_BODY_CANARY");
  });

  it("shows safe preview errors and only retries after another explicit preview request", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const privateBodyError = Object.assign(new Error("PRIVATE_PREVIEW_BODY_CANARY"), { correlationId: "preview-safe-123" });
    const malformedReferenceError = Object.assign(new Error("PRIVATE_PREVIEW_RETRY_CANARY"), { correlationId: "private/reference" });
    const result = {
      selectedCompression: "balanced",
      retrieval: { mode: "hybrid" },
      budget: { estimatedSelectedTokens: 120, configuredTokens: 32_000, truncated: false },
      scopes: { chronicle: [] }
    };
    const api = vi.fn()
      .mockRejectedValueOnce(privateBodyError)
      .mockRejectedValueOnce(malformedReferenceError)
      .mockResolvedValueOnce(result);
    const functions = managementFunctions<{ previewContext: (event?: { preventDefault(): void }) => Promise<void> }>(["safeWorkflowFailure", "previewContext"], {
      elements,
      selectedCampaign: { id: "campaign-preview" },
      campaignSelectionRequest: 5,
      contextPreviewSequence: 0,
      clampedMemoryContextBudget: (value: string) => Number(value),
      api,
      number: (value: number) => String(value)
    });
    const preview = elements.contextPreview as HTMLElement;
    const summary = elements.contextSummary as HTMLElement;
    const previewButton = elements.previewContext as HTMLButtonElement;
    const event = { preventDefault: vi.fn() };

    await functions.previewContext(event);
    expect(api).toHaveBeenCalledTimes(1);
    expect(summary.textContent).toBe("Context preview unavailable. Reference: preview-safe-123.");
    expect(summary.textContent).not.toContain("PRIVATE_PREVIEW_BODY_CANARY");
    expect(previewButton.disabled).toBe(false);

    await functions.previewContext(event);
    expect(api).toHaveBeenCalledTimes(2);
    expect(summary.textContent).toBe("Context preview unavailable.");
    expect(summary.textContent).not.toContain("PRIVATE_PREVIEW_RETRY_CANARY");
    expect(summary.textContent).not.toContain("private/reference");

    await functions.previewContext(event);
    expect(api).toHaveBeenCalledTimes(3);
    expect(preview.textContent).toContain('"selectedCompression": "balanced"');
    expect(summary.textContent).toContain("balanced compression selected");
  });

  it("keeps campaign persistence separate from migration and panel navigation", () => {
    for (const id of [
      "campaignTitle",
      "campaignStatus",
      "campaignTextProvider",
      "campaignTurnControlStyle",
      "campaignStoryLengthProfile",
      "saveCampaign"
    ]) {
      expect(managementDocument.querySelector("#" + id)?.getAttribute("form")).toBe("campaignForm");
    }
    expect(managementDocument.querySelector("#campaignWorldVersion")?.getAttribute("form")).toBeNull();

    const saveStart = managementScript.indexOf("async function saveSelectedCampaign");
    const saveEnd = managementScript.indexOf("\nasync function migrateSelectedCampaign", saveStart);
    const saveSource = managementScript.slice(saveStart, saveEnd);
    const snapshotStart = managementScript.indexOf("function campaignSettingsSnapshot()");
    const snapshotEnd = managementScript.indexOf("\nfunction ", snapshotStart + 1);
    expect(snapshotStart).toBeGreaterThan(-1);
    expect(snapshotEnd).toBeGreaterThan(snapshotStart);
    const snapshotSource = managementScript.slice(snapshotStart, snapshotEnd);
    expect(snapshotSource).toContain("title: elements.campaignTitle.value");
    expect(snapshotSource).toContain("status: elements.campaignStatus.value");
    expect(snapshotSource).not.toContain("textProviderProfileId: elements.campaignTextProvider.value || null");
    expect(snapshotSource).not.toContain("turnControlStyle: elements.campaignTurnControlStyle.value");
    expect(snapshotSource).not.toContain("storyLengthProfile: elements.campaignStoryLengthProfile.value");
    expect(snapshotSource).not.toContain("storyContextBudgetTokens: Number(elements.campaignStoryContextBudgetTokens.value)");
    expect(saveSource).toContain("title:snapshot.title,status:snapshot.status");
    expect(saveSource).not.toContain("savedTurnControlStyle(");
    expect(saveSource).not.toContain("campaignWorldVersion");
  });

  it("maps standard tab keys with wrapping navigation", () => {
    const nextIndex = managementFunction<(key: string, currentIndex: number, count: number) => number>("campaignSettingsPanelIndexForKey");
    expect(nextIndex("ArrowRight", 4, 5)).toBe(0);
    expect(nextIndex("ArrowDown", 1, 5)).toBe(2);
    expect(nextIndex("ArrowLeft", 0, 5)).toBe(4);
    expect(nextIndex("ArrowUp", 3, 5)).toBe(2);
    expect(nextIndex("Home", 3, 5)).toBe(0);
    expect(nextIndex("End", 1, 5)).toBe(4);
    expect(nextIndex("Enter", 2, 5)).toBe(2);
  });

  it("clears campaign controls and restores focus when a refresh leaves no selection", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const managementSelectionErrorIsCurrent = managementFunctionWithBindings<(view: string) => boolean>("managementSelectionErrorIsCurrent", {
      managementSelectionErrorIntent: null, managementNavigationIntent: 0, acceptedManagementRoute: null
    });
    const functions = managementFunctions<{
      setCampaignSettingsPanel: (panelId: string) => void;
      setCampaignSettingsAvailability: (available: boolean) => void;
      clearCampaignEditorSelection: (options?: { focus?: boolean }) => void;
      loadCampaigns: (preselectId?: string, options?: { focusNoSelection?: boolean }) => Promise<void>;
    }>([
      "setCampaignSettingsPanel",
      "setCampaignSettingsAvailability",
      "setCampaignSettingsSectionContentVisibility",
      "clearContextPreviewPresentation",
      "clearCampaignEditorSelection",
      "loadCampaigns"
    ], {
      elements,
      document,
      window: { matchMedia: () => ({ matches: false }) },
      ownerDevice: { getItem: () => null, removeItem: vi.fn() },
      CAMPAIGN_SETTINGS_PANEL_IDS: ["overview", "story", "illustrations", "chronicle", "usage"],
      campaignSelectionRequest: 0,
      activeCampaignSettingsPanel: "overview",
      campaigns: [{ id: "deleted-campaign" }],
      selectedCampaign: { id: "deleted-campaign" },
      campaignSettingsSnapshot: () => ({}),
      canLeaveCampaignEditor: async () => true,
      campaignEditGuard: { reset: () => undefined },
      renderCampaignSaveFeedback: () => undefined,
      renderManagementCampaigns: () => undefined,
      api: async () => ({ campaigns: [] }),
      renderDashboardCampaigns: () => undefined,
      loadDashboardStats: async () => undefined,
      updateStoryViewLink: () => undefined,
      renderIllustrationSettingsVisibility: () => undefined,
      clearDashboardWorkflowError: () => undefined,
      clearWorkflowReadFailure: () => undefined,
      managementSelectionErrorIsCurrent,
      campaignStoryMemorySettings: null,
      renderCampaignStoryMemorySettings: () => undefined
    });
    const staleControlIds = [
      "campaignTitle", "campaignStatus", "campaignWorldVersion", "campaignTextProvider", "campaignTurnControlStyle", "campaignStoryLengthProfile",
      "saveCampaign", "migrateCampaign", "transferCampaign", "editCampaignCharacter", "loadCampaign", "exportCampaign", "deleteCampaign",
      "reindexMemory", "previewContext", "saveEmbeddingConfig", "reindexEmbeddings", "embeddingEnabled", "embeddingProvider", "embeddingModel",
      "embeddingDocumentPrefix", "embeddingQueryPrefix", "embeddingBatchSize", "discoverEmbeddingModels", "budgetTokens", "compression", "memoryQuery"
    ];
    const requiredElement = <T extends HTMLElement>(id: string): T => {
      const element = elements[id];
      if (!element) throw new Error(`Expected #${id} in the management fixture.`);
      return element as T;
    };
    const staleControls = staleControlIds.map((id) => requiredElement<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(id));
    for (const control of staleControls) control.disabled = false;
    const memoryTitle = requiredElement<HTMLElement>("memoryTitle");
    const campaignEditorSummary = requiredElement<HTMLElement>("campaignEditorSummary");
    const campaignSettingsRail = requiredElement<HTMLElement>("campaignSettingsRail");
    const campaignCostSection = requiredElement<HTMLElement>("campaignCostSection");
    const campaignTabOverview = requiredElement<HTMLButtonElement>("campaignTabOverview");
    const campaignPanelOverview = requiredElement<HTMLElement>("campaignPanelOverview");
    const campaignPanelChronicle = requiredElement<HTMLElement>("campaignPanelChronicle");
    const advancedBodies = [...document.querySelectorAll<HTMLElement>("[data-campaign-section-body]")]
      .filter((body) => body.dataset.campaignSectionBody !== "overview");
    const campaignStatusMessage = requiredElement<HTMLElement>("campaignStatusMessage");
    const refreshCampaigns = requiredElement<HTMLButtonElement>("refreshCampaigns");
    let focusedControlId = "";
    refreshCampaigns.focus = () => { focusedControlId = refreshCampaigns.id; };
    memoryTitle.textContent = "Deleted campaign";
    campaignEditorSummary.textContent = "active · Stale World v4 · Mira";
    campaignStatusMessage.textContent = "Stale campaign feedback";
    campaignStatusMessage.classList.remove("hidden");
    for (const body of advancedBodies) body.classList.remove("hidden");
    functions.setCampaignSettingsPanel("chronicle");

    await functions.loadCampaigns("", { focusNoSelection: true });

    expect([...campaignSettingsRail.querySelectorAll<HTMLButtonElement>("[role=tab]")].every((tab) => tab.disabled)).toBe(true);
    expect(staleControls.every((control) => control.disabled)).toBe(true);
    expect(memoryTitle.textContent).toBe("Select a campaign");
    expect(campaignEditorSummary.textContent).toBe("");
    expect(campaignCostSection.classList.contains("hidden")).toBe(true);
    expect(campaignTabOverview.getAttribute("aria-selected")).toBe("true");
    expect(campaignPanelOverview.hidden).toBe(false);
    expect(campaignPanelChronicle.hidden).toBe(true);
    expect(advancedBodies.every((body) => body.classList.contains("hidden"))).toBe(true);
    expect(advancedBodies.every((body) => body.dataset.selectionHidden === "true")).toBe(true);
    expect(campaignStatusMessage.textContent).toBe("");
    expect(campaignStatusMessage.classList.contains("hidden")).toBe(true);
    expect(focusedControlId).toBe("refreshCampaigns");
  });

  it("keeps the no-selection editor clean after a successful deletion", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const requiredElement = <T extends HTMLElement>(id: string): T => {
      const element = elements[id];
      if (!element) throw new Error(`Expected #${id} in the management fixture.`);
      return element as T;
    };
    const campaignStatusMessage = requiredElement<HTMLElement>("campaignStatusMessage");
    const managementSelectionErrorIsCurrent = managementFunctionWithBindings<(view: string) => boolean>("managementSelectionErrorIsCurrent", {
      managementSelectionErrorIntent: null, managementNavigationIntent: 0, acceptedManagementRoute: null
    });
    requiredElement<HTMLButtonElement>("refreshCampaigns").focus = () => undefined;
    const functions = managementFunctions<{
      setCampaignSettingsPanel: (panelId: string) => void;
      setCampaignSettingsAvailability: (available: boolean) => void;
      clearCampaignEditorSelection: (options?: { focus?: boolean }) => void;
      loadCampaigns: (preselectId?: string, options?: { focusNoSelection?: boolean }) => Promise<void>;
      campaignMessage: (message: string, type?: string) => void;
      deleteSelectedCampaign: () => Promise<void>;
    }>([
      "setCampaignSettingsPanel",
      "setCampaignSettingsAvailability",
      "clearContextPreviewPresentation",
      "clearCampaignEditorSelection",
      "loadCampaigns",
      "campaignMessage",
      "deleteSelectedCampaign"
    ], {
      elements,
      document,
      window: { matchMedia: () => ({ matches: false }) },
      CAMPAIGN_SETTINGS_PANEL_IDS: ["overview", "story", "illustrations", "chronicle", "usage"],
      campaignSelectionRequest: 0,
      worldSelectionIntentEpoch: 0,
      activeCampaignSettingsPanel: "overview",
      campaigns: [{ id: "deleted-campaign" }],
      selectedCampaign: { id: "deleted-campaign", title: "Deleted campaign" },
      campaignSettingsSnapshot: () => ({}),
      selectedWorld: null,
      ownerDevice: { getItem: () => null, removeItem: vi.fn() },
      canLeaveCampaignEditor: async () => true,
      campaignEditGuard: { reset: () => undefined },
      renderCampaignSaveFeedback: () => undefined,
      requestTypedDelete: async () => true,
      campaignStoryMemorySettings: null,
      managementSelectionErrorIsCurrent,
      addWorkflowRetry: () => undefined,
      clearDashboardWorkflowError: () => undefined,
      clearWorkflowReadFailure: () => undefined,
      renderCampaignStoryMemorySettings: () => undefined,
      dashboardWorkflowErrors: new Map(),
      api: async (path: string, options?: { method?: string }) => {
        if (options?.method === "DELETE") return {};
        if (path === "/api/v1/campaigns") return { campaigns: [] };
        throw new Error(`Unexpected request: ${path}`);
      },
      renderManagementCampaigns: () => undefined,
      renderDashboardCampaigns: () => undefined,
      loadDashboardStats: async () => undefined,
      updateStoryViewLink: () => undefined,
      renderIllustrationSettingsVisibility: () => undefined,
      loadWorlds: async () => undefined
    });

    campaignStatusMessage.textContent = "Stale campaign feedback";
    campaignStatusMessage.classList.remove("hidden");

    await functions.deleteSelectedCampaign();

    expect(campaignStatusMessage.textContent).toBe("");
    expect(campaignStatusMessage.classList.contains("hidden")).toBe(true);
  });

  it("navigates to provider management with an anchor", () => {
    expect(storyHtml).toContain('<a id="btnGettingConfigureProviders" class="buttonish accent grow" href="/app/settings?section=providers">Open Provider Management in Nexus</a>');
  });

  it("provides one Setup entrypoint for application and campaign prompt templates", () => {
    expect(managementHtml).toContain('id="navPromptLibrary"');
    expect(promptHtml).toContain('id="prompt-library"');
    expect(promptHtml).toContain('id="promptLibraryScope"');
    expect(promptHtml).toContain('id="promptLibraryContent"');
    expect(promptHtml).toContain('id="promptLibraryPreview"');
    expect(promptHtml).toContain('id="promptLibraryPreviewContent"');
    expect(promptHtml).toContain('id="promptLibraryCampaign"');
    expect(promptHtml).toContain('id="promptLibraryCategories"');
    expect(promptHtml).toContain('id="promptLibraryPrevious"');
    expect(promptHtml).toContain('id="promptLibraryNext"');
    expect(promptHtml).toContain('id="promptLibraryDiscard"');
    expect(promptHtml).toContain('id="promptLibraryUnsaved"');
    expect(promptScript).toContain('function loadPromptLibrary()');
    expect(promptScript).toContain('ports.preview(');
    expect(promptScript).toContain("promptLibraryEditorBaseline");
    expect(promptScript).toContain("promptLibraryIsDirty()");
    expect(promptScript).toContain('ports.save(');
    expect(managementCss).toContain(".prompt-library-toolbar label.hidden { display: none; }");
  });

  it("sends the selected campaign to the effective-prompt preview only in campaign scope", async () => {
    const { document } = parseHTML(promptHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, any>;
    const template = { key: "story_system" };
    const calls: Array<Record<string, unknown>> = [];
    const api = vi.fn(async (_path: string, options: { body: string }) => {
      calls.push(JSON.parse(options.body));
      return { sections: [], unresolvedVariables: [], estimatedTokens: 0 };
    });
    const run = async (campaignId: string) => {
      const functions = managementFunctions<{ renderPromptLibraryPreview: () => Promise<void> }>(
        ["renderPromptLibraryPreview"], {
          elements, ports: { preview: (body: unknown) => api("", {body: JSON.stringify(body)}) }, signal: new AbortController().signal, promptLibrarySelectedTemplate: () => template,
          promptLibraryPreviewVisible: true, promptLibraryPreviewSequence: 0,
          promptLibraryCampaignId: () => campaignId
        });
      await functions.renderPromptLibraryPreview();
    };

    await run("campaign-a");
    expect(calls[0]).toMatchObject({ key: "story_system", campaignId: "campaign-a" });

    await run("");
    expect(calls[1]).toMatchObject({ key: "story_system" });
    expect(calls[1]).not.toHaveProperty("campaignId");
  });

  it("explains every structured character field and the AI organizer on hover", () => {
    expect(managementHtml).toContain('id="organizeCharacterProfile"');
    expect(managementHtml).toContain("Asks AI to propose evidence-backed field assignments from the current profile, legacy guidance, and world lore");
    for (const fieldId of [
      "characterName", "characterGuidance", "characterAliases", "characterPronouns",
      "characterRole", "characterBackground", "characterPersonality", "characterMotivations",
      "characterGoals", "characterFearsAndConflicts", "characterKeyRelationships",
      "characterNarrativeHooks", "characterVoiceAndMannerisms", "characterOtherGuidance",
      "characterAncestryOrSpecies", "characterApparentAge", "characterGenderPresentation",
      "characterBuild", "characterSkinOrComplexion", "characterFace", "characterEyes",
      "characterHair", "characterDistinguishingFeatures", "characterClothing",
      "characterEquipmentAndAccessories", "characterOtherVisualDetails", "characterUnclassifiedNotes"
    ]) {
      const index = managementHtml.indexOf(`id="${fieldId}"`);
      expect(index, `${fieldId} should be present`).toBeGreaterThan(-1);
      expect(managementHtml.slice(Math.max(0, index - 500), index)).toContain("title=");
    }
    expect(managementScript).toContain('label.title = field.title;');
  });

  it("shows example placeholders in empty editable character fields", () => {
    for (const fieldId of [
      "characterName", "characterAliases", "characterPronouns", "characterRole",
      "characterBackground", "characterPersonality", "characterMotivations", "characterGoals",
      "characterFearsAndConflicts", "characterKeyRelationships", "characterNarrativeHooks",
      "characterVoiceAndMannerisms", "characterOtherGuidance", "characterAncestryOrSpecies",
      "characterApparentAge", "characterGenderPresentation", "characterBuild",
      "characterSkinOrComplexion", "characterFace", "characterEyes", "characterHair",
      "characterDistinguishingFeatures", "characterClothing", "characterEquipmentAndAccessories",
      "characterOtherVisualDetails", "characterUnclassifiedNotes"
    ]) {
      expect(managementDocument.getElementById(fieldId)?.getAttribute("placeholder"), fieldId).toBeTruthy();
    }
    expect(managementScript).toContain("input.placeholder = field.placeholder;");
  });

  it("shows a subtle live progress indicator while AI organization is running", () => {
    expect(managementHtml).toContain('id="organizeCharacterProfileProgress"');
    expect(managementHtml).toContain('aria-label="Organizing character profile"');
    expect(managementHtml).toContain('class="organize-profile-spinner"');
    expect(managementCss).toContain(".organize-profile-progress");
    expect(managementCss).toContain(".organize-profile-progress.hidden { display: none; }");
    expect(managementCss).toContain("@keyframes organize-profile-spin");
    expect(managementScript).toContain("function setCharacterProfileOrganizationProgress(active)");
    expect(managementScript).toContain("setCharacterProfileOrganizationProgress(true);");
    expect(managementScript).toContain("setCharacterProfileOrganizationProgress(false);");
  });

  it("places character organization status above the profile fields", () => {
    const statusIndex = managementHtml.indexOf('id="characterStatus"');
    expect(statusIndex).toBeGreaterThan(managementHtml.indexOf('id="characterDialogDescription"'));
    expect(statusIndex).toBeLessThan(managementHtml.indexOf('id="characterAliases"'));
  });

  it("dismisses every Nexus modal from its backdrop while protecting unsaved form edits", () => {
    expect(managementHtml).toContain('id="discardChangesDialog"');
    expect(managementHtml).toContain("Discard unsaved changes?");
    expect(managementHtml).toContain('id="deleteDialog" class="confirm-dialog" data-dismiss-mode="cancel"');
    expect(managementScript).toContain("function modalFormSnapshot(dialog)");
    expect(managementScript).toContain("function openManagedModal(dialog)");
    expect(managementScript).toContain("function clickedDialogBackdrop(dialog, event)");
    expect(managementScript).toContain("function requestModalDismissal(dialog)");
    expect(managementScript).toContain("function installClickAwayModalDismissal()");
    expect(managementScript).toContain('dialog.close("cancel")');
    expect(managementScript).toContain('discardModalTarget?.open');
    expect(managementScript).toContain("if (dialog === elements.characterDialog && characterModalBusy) return;");
  });

  it("treats only a direct click outside dialog bounds as a backdrop click", () => {
    const clickedDialogBackdrop = managementFunction<(dialog: { getBoundingClientRect: () => DOMRect }, event: { target: unknown; clientX: number; clientY: number }) => boolean>("clickedDialogBackdrop");
    const dialog = { getBoundingClientRect: () => ({ left: 20, right: 120, top: 30, bottom: 130 } as DOMRect) };
    expect(clickedDialogBackdrop(dialog, { target: {}, clientX: 10, clientY: 20 })).toBe(false);
    expect(clickedDialogBackdrop(dialog, { target: dialog, clientX: 60, clientY: 70 })).toBe(false);
    expect(clickedDialogBackdrop(dialog, { target: dialog, clientX: 10, clientY: 20 })).toBe(true);
  });

  it("does not offer a classifier provider role in legacy Nexus", () => {
    expect(managementHtml).not.toContain('<option value="intent">Turn intent classification</option>');
    expect(managementHtml).not.toContain("Auto turn-intent classification");
    expect(managementScript).not.toContain("Classifies Auto as Action or Scene direction");
  });

  it("renders retained intent provenance without provider actions while active profiles remain actionable", () => {
    const { document } = parseHTML(providerHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const api = vi.fn();
    const { renderProviderProfiles } = managementFunctions<{
      renderProviderProfiles: () => void;
    }>(["renderProviderProfiles"], {
      elements,
      document,
      providers: [
        { id: "intent-1", name: "Historical classifier", providerRole: "intent", providerType: "openai_compatible", defaultModel: "old-model", requestTimeoutMs: 300000, enabled: true, isDefault: true },
        { id: "text-1", name: "Story text", providerRole: "text", providerType: "openai_compatible", defaultModel: "story-model", requestTimeoutMs: 300000, enabled: true, isDefault: false }
      ],
      providerTypeLabel: () => "OpenAI compatible",
      renderProviderReadiness: vi.fn(),
      beginProviderEdit: vi.fn(),
      enabledProviders: (role: string) => role === "text" ? [{ id: "text-1" }] : [],
      api,
      loadProviders: vi.fn(),
      providerMessage: vi.fn(),
      editingProviderId: "",
      createProviderPresetsApi: () => ({}),
      providerTextSelection: (provider: { defaultModel: string }) => ({ kind: "model", modelId: provider.defaultModel }),
      window: { confirm: () => false }
    });

    renderProviderProfiles();
    const rows = [...document.querySelectorAll(".provider-profile")];
    const retired = rows.find((row) => row.textContent?.includes("Historical classifier"));
    const active = rows.find((row) => row.textContent?.includes("Story text"));
    expect(retired?.textContent).toContain("Retired classifier profile");
    expect(retired?.querySelectorAll("button")).toHaveLength(0);
    expect(active?.querySelector("button")).not.toBeNull();
    expect(api).not.toHaveBeenCalled();
  });

  it("does not render a deferred image job after A to B to A selection changes", async () => {
    const start = managementScript.indexOf("async function loadLatestImageJob");
    const end = managementScript.indexOf("\nasync function importStoryObject", start);
    const source = managementScript.slice(start, end);
    let resolveJobs: ((value: { jobs: unknown[] }) => void) | undefined;
    const jobs = new Promise<{ jobs: unknown[] }>((resolve) => { resolveJobs = resolve; });
    const rendered = vi.fn();
    const loader = Function("api", "renderImageJobStatus", "monitorImageJob", `
      let selectedCampaign = { id: "campaign-a" };
      let campaignSelectionRequest = 1;
      ${source}
      return {
        loadLatestImageJob,
        select(id, token) { selectedCampaign = { id }; campaignSelectionRequest = token; }
      };
    `)(async () => jobs, rendered, vi.fn()) as {
      loadLatestImageJob: () => Promise<void>;
      select: (id: string, token: number) => void;
    };

    const pending = loader.loadLatestImageJob();
    loader.select("campaign-b", 2);
    loader.select("campaign-a", 3);
    resolveJobs?.({ jobs: [{ id: "stale-job", status: "queued" }] });
    await pending;

    expect(rendered).not.toHaveBeenCalled();
  });

  it.each([
    ["loadEmbeddingConfig", "async function loadIllustrationConfig"],
    ["loadIllustrationConfig", "function illustrationPolicyUsesLibrary"]
  ])("does not assign deferred %s data after A to B to A selection changes", async (name, nextMarker) => {
    const start = managementScript.indexOf(`async function ${name}`);
    const end = managementScript.indexOf(`\n${nextMarker}`, start);
    const source = managementScript.slice(start, end);
    let resolveResult: ((value: Record<string, unknown>) => void) | undefined;
    const result = new Promise<Record<string, unknown>>((resolve) => { resolveResult = resolve; });
    const loader = Function("api", `
      let selectedCampaign = { id: "campaign-a" };
      let campaignSelectionRequest = 1;
      let embeddingConfig = null;
      let illustrationConfig = null;
      const elements = {};
      ${source}
      return {
        run: ${name},
        values() { return { embeddingConfig, illustrationConfig }; },
        select(id, token) { selectedCampaign = { id }; campaignSelectionRequest = token; }
      };
    `)(async () => result) as {
      run: () => Promise<void>;
      values: () => { embeddingConfig: unknown; illustrationConfig: unknown };
      select: (id: string, token: number) => void;
    };
    const pending = loader.run();
    loader.select("campaign-b", 2);
    loader.select("campaign-a", 3);
    resolveResult?.({ enabled: true, sourcePolicy: "off" });
    await pending;
    expect(loader.values()).toEqual({ embeddingConfig: null, illustrationConfig: null });
  });

  it("configures Sogni as an independent illustration provider without exposing stored secrets", () => {
    expect(providerHtml).toContain('<option value="sogni">Sogni Creative Workflow (REST)</option>');
    expect(providerHtml).toContain('<option value="sogni_sdk">Sogni Supernet SDK</option>');
    expect(providerHtml).toContain('id="providerSogniSettings" class="hidden" aria-hidden="true"');
    expect(providerHtml).toContain('id="providerSogniImageCount"');
    expect(providerHtml).toContain('<option value="2">2 images</option>');
    expect(providerHtml).toContain('id="providerSogniModelDiscoveryEnabled"');
    expect(providerHtml).not.toContain('id="providerSogniSensitiveContentFilter"');
    expect(providerHtml).toContain("This Creative Workflow provider does not support NSFW content");
    expect(providerHtml).toContain('id="providerSogniContentFilter"');
    expect(providerScript).toContain('contentFilter: "enabled"');
    expect(providerHtml).not.toContain('id="providerSogniSupportsSafeContentFilter"');
    expect(providerScript).toContain('sogni: "https://api.sogni.ai"');
    expect(providerScript).toContain('maximumPollIntervalMs: Math.round(Number(elements.providerSogniMaximumPollIntervalSeconds.value) * 1000)');
    expect(providerScript).toContain('generationTimeoutMs: Math.round(Number(elements.providerSogniGenerationTimeoutSeconds.value) * 1000)');
    expect(providerScript).toContain('elements.providerApiKey.value = "";');
    expect(providerScript).not.toContain('elements.providerApiKey.value = provider.');
  });

  it("routes illustration refinement customization through the central Prompt Library", () => {
    expect(managementHtml).toContain('id="navPromptLibrary"');
    expect(promptHtml).toContain('id="promptLibraryScope"');
    expect(promptHtml).toContain('id="promptLibraryContent"');
    expect(managementHtml).toContain("The AI refinement prompt is edited in the Prompt Library (Illustration refinement), where campaign overrides apply to every segment job.");
    expect(managementHtml).not.toContain('<textarea id="illustrationRefinementPrompt"');
    expect(managementHtml).not.toContain('id="illustrationPromptDialog"');
    expect(managementScript).not.toContain("function renderIllustrationPromptSummary()");
    expect(managementScript).not.toContain("Using the default refinement prompt.");
    expect(managementScript).not.toContain("Using a custom campaign prompt.");
    // The illustration-config save must still carry the campaign's stored refinementPrompt
    // unchanged, so saving other illustration settings never resets it to the shipped default.
    expect(managementScript).toContain("refinementPrompt: illustrationRefinementPromptValue");
    // Art style and exclusions are sent on every save so they are never reset to defaults.
    expect(managementScript).toContain("artStyle: elements.illustrationArtStyle.value");
    expect(managementScript).toContain("negativePrompt: elements.illustrationNegativePrompt.value");
    expect(managementScript).toContain("function openIllustrationPromptEditor()");
    expect(managementScript).toContain('campaignId=${encodeURIComponent(selectedCampaign.id)}&prompt=illustration_refinement');
    expect(managementScript).toContain('elements.illustrationSegmentPromptMode.value === "ai_refined"');
  });

  it("hides text-generation limits for every illustration provider role", () => {
    expect(providerHtml.match(/class="text-model-setting"/g)).toHaveLength(4);
    expect(providerScript).toContain('const illustration = elements.providerRole.value === "image";');
    expect(providerScript).toContain('field.classList.toggle("hidden", illustration)');
    expect(providerScript).toContain('field.hidden = illustration');
    expect(managementCss).toContain('.provider-form .text-model-setting.hidden { display: none; }');
    expect(providerScript).toContain('...(!isIllustrationProviderForm() ? {');
  });

  it("offers retained images for world covers but not manual story illustration selection", () => {
    expect(managementHtml).toContain('id="chooseWorldCover"');
    expect(managementHtml).toContain('id="assetLibraryDialog"');
    expect(managementHtml).toContain('id="assetLibraryFilters"');
    expect(managementHtml).toContain('/vendor/photoswipe/photoswipe.css');
    expect(managementScript).toContain('createImageLibraryBrowser');
    expect(imageLibraryScript).toContain('/api/v1/assets?${parameters(');
    expect(imageLibraryScript).toContain('PhotoSwipeLightbox');
    expect(imageLibraryScript).toContain('Search image metadata');
    expect(imageLibraryScript).toContain('Edit image metadata');
    expect(managementScript).toContain('/cover-asset`');
    expect(storyHtml).not.toContain('id="btnChooseImageLibrary"');
    expect(storyHtml).not.toContain('id="assetLibraryDialog"');
    expect(storyScript).not.toContain('choose-image-library');
    expect(storyScript).not.toContain('openTurnAssetLibrary');
    expect(storyScript).not.toContain('/illustration-asset`');
  });

  it("leaves fiction-boundary validation exclusively to the Nexus Story Engine", () => {
    expect(storyScript).not.toContain("STORY_RPG_MECHANIC_PATTERNS");
    expect(storyScript).not.toContain("storyRpgMechanicLeakFields");
    expect(storyScript).not.toContain("repairStatelessStoryRpgLeak");
    expect(storyScript).not.toContain("sanitizeFullHistoryRpgMechanics");
  });

  it("uses Nexus branding and focused management navigation", () => {
    expect(storyHtml).toContain('<strong>Infinite Quest</strong>');
    expect(storyHtml).toContain('src="/nexus/nexus-mark.png"');
    expect(storyHtml).toContain('id="btnNexusDashboard"');
    expect(storyHtml).toContain('href="/nexus/#world-library"');
    expect(storyHtml).toContain('href="/app/settings?section=providers"');
    expect(storyHtml).not.toContain("modelSettingsDialog");
    expect(storyHtml).not.toContain("infiniteWorldsImportDialog");
    expect(storyHtml).not.toContain('id="importFile"');
    expect(storyScript).not.toContain("function loadStory(file)");
  });

  it("keeps management navigation separate from authoritative story persistence", () => {
    expect(storyHtml).toContain('id="btnWorldManagement" href="/nexus/#world-library"');
    expect(storyHtml).toContain('id="btnProviderSetup" href="/app/settings?section=providers"');
    expect(storyScript).not.toContain("localStorage.setItem(\"storyState\"");
    expect(storyScript).not.toContain("syncInlineWorldEditorState");
  });

  it("consolidates Infinite Worlds files into the World Management importer", () => {
    expect(managementHtml).toContain('id="infiniteWorldsOptions"');
    expect(managementHtml).toContain('value="world_json"');
    expect(managementHtml).toContain('value="world_text"');
    expect(managementHtml).toContain('value="story_text"');
    expect(managementHtml).toContain('accept=".zip,.story,.json,.txt,application/zip,application/x-zip-compressed,application/json,text/plain"');
    expect(managementScript).toContain('/api/v1/imports/infinite-worlds/preview');
    expect(managementScript).toContain('/api/v1/imports/infinite-worlds');
  });

  it("can attach a portable campaign backup to an explicit world version", () => {
    expect(managementHtml).toContain('id="campaignImportOptions"');
    expect(managementHtml).toContain('id="campaignImportDestination"');
    expect(managementHtml).toContain('id="campaignImportWorld"');
    expect(managementHtml).toContain('id="campaignImportVersion"');
    expect(managementScript).toContain("async function previewPortableCampaign(sourceName, story)");
    expect(managementScript).toContain('characterStrategy: "preserve_source"');
    expect(managementScript).toContain("targetWorldVersionId");
    expect(managementHtml).toContain("Target-world defaults are not merged automatically");
  });

  it("uses structured playable-character rosters for manual, imported, and generated worlds", () => {
    expect(managementHtml).toContain('id="playableCharacterRoster"');
    expect(managementHtml).toContain('id="addCanStartAs"');
    expect(managementHtml).toContain('id="newCampaignCharacter"');
    expect(managementHtml).toContain("A published version requires at least one character in Can start as");
    expect(managementHtml).toContain("World imports retain every playable character.");
    expect(managementHtml).not.toContain('id="worldCharacter"');
    expect(managementHtml).not.toContain("Legacy/default character guidance");
    expect(managementScript).toContain("function renderPlayableCharacterRoster(characters = [], { collapse = false } = {})");
    expect(managementScript).toContain("playableCharactersFromContent(worldAuthorWorkingContent)");
    expect(managementScript).not.toContain("Legacy/default character");
    expect(managementScript).toMatch(/async function loadWorldVersionPlayableCharacters\(selection = \{\}\)/);
    expect(managementScript).toContain("characterApi.worlds.playableCharacters(worldVersionId)");
    expect(managementScript).toContain("selectedCharacterId");
    expect(managementScript).toContain("const characterCount = Array.isArray(preview.characters) ? preview.characters.length : 0;");
    expect(managementScript).toContain("all ${characterCount} playable character");
    expect(managementScript).not.toContain("preview.characters.length || 1");
    expect(managementScript).toContain('elements.infiniteWorldsCharacterField.classList.add("hidden");');
  });

  it("lets organization use notes before story fields are completed, and saves a name-only character", () => {
    const elements = { characterName: { value: "Mira" }, characterGuidance: { value: "" }, characterRole: {}, characterUnclassifiedNotes: {} };
    const profile = { story: { role: "" }, unclassifiedNotes: "A patient guide" };
    const { characterFromForm } = managementFunctions<{ characterFromForm: (options?: { forOrganization: boolean }) => unknown }>(["characterFromForm", "characterMechanicsFromForm"], {
      elements, profileFromForm: () => profile, profileHasGuidance: () => false, worldCharacterEditor: worldEditorStub, characterUseFromForm: () => worldEditorStub.fields(), editingCharacterId: "",
      characterModalWorkingCharacter: { id: "mira", extension: "preserved" }, opaqueCharacterId: () => "new", characterRowsFromForm: () => []
    });
    expect(characterFromForm({ forOrganization: true })).toMatchObject({ name: "Mira", profile, extension: "preserved" });
    expect(characterFromForm()).toMatchObject({ name: "Mira", campaignUse: "playable" });
    elements.characterName.value = "";
    try { characterFromForm(); throw new Error("Expected validation"); } catch (error) {
      expect(error).toMatchObject({ control: elements.characterName });
    }
    elements.characterName.value = "Mira";
    profile.unclassifiedNotes = "   ";
    expect(() => characterFromForm({ forOrganization: true })).toThrow(/notes|source/i);
  });

  it("shows manual fallback when text generation is unavailable and hides it for campaign editing", () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLInputElement & HTMLDetailsElement>;
    for (const [scope, provider, fallbackVisible, generatorVisible] of [
      ["world", null, true, false], ["world", {}, false, true], ["campaign", null, false, false]
    ] as const) {
      const { updateCharacterGeneratorAvailability } = managementFunctions<{ updateCharacterGeneratorAvailability: () => boolean }>(["updateCharacterGeneratorAvailability"], {
        elements, worldCharacterEditor: scope === "world" ? worldEditorStub : null, configuredDefaultTextProvider: () => provider, worldAuthorWorkingContent: {}, worldAuthorMode: "create", characterModalBusy: false, suggestionApply: null
      });
      expect(updateCharacterGeneratorAvailability()).toBe(generatorVisible);
      expect(elements.characterGeneratorUnavailable!.classList.contains("hidden")).toBe(!fallbackVisible);
      expect(elements.generateCharacter!.disabled).toBe(!generatorVisible);
    }
  });

  it("keeps AI drafting and notes reachable before optional character detail", () => {
    const dialog = managementDocument.querySelector("#characterDialog")!;
    const generator = dialog.querySelector("#characterGenerator")!;
    expect(generator.parentElement?.id).toBe("characterForm");
    expect(dialog.querySelector("#characterStoryDetails #characterMotivations")).not.toBeNull();
    expect(dialog.querySelector("#characterStoryDetails #characterRole")).toBeNull();
    expect(dialog.querySelector("#characterGeneratorUnavailable")?.textContent).toMatch(/Provider Setup.*manually/s);
    expect(dialog.querySelector("#characterImportedGuidance")?.tagName).toBe("SECTION");
  });

  it("asks before generation replaces a filled character and preserves a declined draft", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLInputElement & HTMLDetailsElement>;
    elements.characterName!.value = "Mira";
    elements.characterGeneratorPrompt!.value = "A traveler";
    let requested = false;
    const { generateCharacterFromPrompt } = managementFunctions<{ generateCharacterFromPrompt: () => Promise<void> }>(["generateCharacterFromPrompt"], {
      elements, worldAuthorBusy: false, worldCharacterEditor: worldEditorStub, characterUseFromForm: () => worldEditorStub.fields(), worldAuthorWorkingContent: {}, characterModalBusy: false,
      configuredDefaultTextProvider: () => ({}), window: { confirm: () => false }, WORLD_PROFILE_FIELDS: [],
      profileFromForm: () => ({}), setCharacterModalControls: () => {}, setCharacterStatus: () => {},
      worldContentFromForm: () => ({}), editingCharacterId: "", api: async () => { requested = true; return {}; }
    });
    await generateCharacterFromPrompt();
    expect(requested).toBe(false);
    expect(elements.characterName!.value).toBe("Mira");
  });

  it("hides campaign mechanics as a complete disclosure", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLInputElement & HTMLDetailsElement>;
    elements.characterName!.focus = () => {};
    const { openCampaignCharacterDialog } = managementFunctions<{ openCampaignCharacterDialog: () => Promise<void> }>(["openCampaignCharacterDialog"], {
      elements, document, HTMLElement: document.defaultView!.HTMLElement, selectedCampaign: { id: "campaign" }, characterApi: { campaigns: { getCharacterProfile: async () => ({ name: "Mira", profile: {} }) }, generation: { syncStatus: async () => ({ pendingGeneration: null, generationRecovery: null }) } },
      campaignProfileEditorRecord: (profile: unknown) => profile, setCampaignCharacterReviewLock: () => {},
      createCampaignMainController: () => ({ setLocked: () => {} }),
      mountMainCharacterWorkspace: () => ({ refresh() {}, dispose() {} }), campaignCharacterPresentation: null,
      campaignCharacterController: null, campaignCharacterLocked: false, campaignCharacterOpenEpoch: 0, campaignCharacterGenerationLocked: () => false,
      campaignCharacterProfileRevision: 0, editingCharacterId: "", worldCharacterEditor: null,
      characterProfileOrganizationResult: null,
      populateCharacterForm: () => {}, setCharacterStatus: () => {}, setCharacterModalControls: () => {}, openEditDialog: () => {},
      campaignMessage: (message: string) => { throw new Error(message); }
    });
    await openCampaignCharacterDialog();
    expect(elements.characterMechanics!.classList.contains("hidden")).toBe(true);
  });

  it("campaign-mode character dialog hides the stats and Game trackers sections for a Storyteller campaign and saves them unchanged", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLInputElement & HTMLDetailsElement>;
    elements.characterName!.focus = () => {};
    const { openCampaignCharacterDialog } = managementFunctions<{ openCampaignCharacterDialog: () => Promise<void> }>(["openCampaignCharacterDialog"], {
      elements, document, HTMLElement: document.defaultView!.HTMLElement, selectedCampaign: { id: "campaign", turnControlStyle: "flexible_scene" }, characterApi: { campaigns: { getCharacterProfile: async () => ({ name: "Mira", profile: {}, rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "" }], defaultTriggers: [{ id: "trust", name: "Trust", value: "wary", rules: "" }] }) }, generation: { syncStatus: async () => ({ pendingGeneration: null, generationRecovery: null }) } },
      campaignProfileEditorRecord: (profile: unknown) => profile, setCampaignCharacterReviewLock: () => {},
      createCampaignMainController: () => ({ setLocked: () => {} }),
      mountMainCharacterWorkspace: () => ({ refresh() {}, dispose() {} }), campaignCharacterPresentation: null,
      campaignCharacterController: null, campaignCharacterLocked: false, campaignCharacterOpenEpoch: 0, campaignCharacterGenerationLocked: () => false,
      campaignCharacterProfileRevision: 0, editingCharacterId: "", worldCharacterEditor: null,
      characterProfileOrganizationResult: null,
      populateCharacterForm: () => {}, setCharacterStatus: () => {}, setCharacterModalControls: () => {}, openEditDialog: () => {},
      campaignMessage: (message: string) => { throw new Error(message); }
    });
    await openCampaignCharacterDialog();
    expect(elements.characterMechanics!.classList.contains("hidden")).toBe(true);
    expect(elements.characterMechanicsFields!.classList.contains("hidden")).toBe(true);
    // The campaign profile save is name + profile only, so stored stats and trackers are never sent and cannot be replaced.
    expect(campaignCharacterProfileUpdateSchema.safeParse({ name: "Mira", profile: {}, expectedRevision: 1, rpgStats: [], defaultTriggers: [] }).success).toBe(false);
    expect(Object.keys(campaignCharacterProfileUpdateSchema.parse({ name: "Mira", profile: {}, expectedRevision: 1 })).sort())
      .toEqual(["editSource", "expectedRevision", "name", "profile"]);
  });

  it("uses one reviewed character modal for adding, editing, generating, and deleting", () => {
    expect(managementHtml.match(/id="characterDialog"/g)).toHaveLength(1);
    expect(managementHtml).toContain('id="characterForm"');
    expect(managementDocument.querySelector("#characterName")?.hasAttribute("required")).toBe(true);
    expect(managementHtml).toContain('id="characterGuidance"');
    expect(managementHtml).toContain('id="characterRole"');
    expect(managementHtml).toContain('id="characterAncestryOrSpecies"');
    expect(managementHtml).toContain('id="organizeCharacterProfile"');
    expect(managementHtml).toContain('id="characterProfileReviewDialog"');
    expect(managementHtml).toContain('id="characterStats"');
    expect(managementHtml).toContain('id="addCharacterStat"');
    expect(managementHtml).toContain('id="characterTrackers"');
    expect(managementHtml).toContain('id="addCharacterTracker"');
    expect(managementHtml).toContain('id="deleteCharacter"');
    expect(managementHtml).toContain('id="saveCharacter"');
    expect(managementHtml).toContain('id="characterGenerator" class="character-generator hidden"');
    expect(managementHtml).toContain('id="characterGeneratorPrompt"');
    expect(managementHtml).toContain('id="generateCharacter"');
    expect(managementHtml).toContain("Generation only fills this form. Review and apply it; save the parent world draft to persist changes.");
    expect(managementCss).toContain(".character-dialog-modal");
    expect(managementCss).toContain(".character-edit-row");
    expect(managementCss).toContain(".character-roster-card:hover");
    expect(managementScript).toContain("function openWorldCharacterEditor(characterId = null, { preset = null, concept = false, suggestion = null, apply = null, refine = false } = {})");
    expect(managementScript).toContain("edit: (characterId) => openWorldCharacterEditor(characterId),");
    expect(managementScript).toContain("bindWorldRosterAdd(elements.playableCharacterRoster, addWorldRosterCharacter);");
    expect(managementScript).toContain("function updateWorldAuthorCharacters(characters)");
    expect(managementScript).toContain("async function saveCharacterFromModal(event)");
    expect(managementScript).toContain("async function deleteCharacterFromModal()");
    expect(managementScript).toContain("Published versions and existing campaigns remain unchanged.");
    expect(managementScript).toContain("error.control = elements.characterName;");
    expect(managementScript).toContain("error.control = elements.characterUnclassifiedNotes;");
    expect(managementScript).toContain("must be a whole number from 1 to 99");
  });

  it("groups optional authoring fields without removing their serialized controls", () => {
    const characterDialog = managementDocument.querySelector("#characterDialog")!;
    const appearance = characterDialog.querySelector("#characterAppearance")!;
    const mechanics = characterDialog.querySelector("#characterMechanics")!;
    const imported = characterDialog.querySelector("#characterImportedGuidance")!;
    expect(appearance.querySelector("#characterClothing")).not.toBeNull();
    expect(mechanics.querySelector("#characterStats")).not.toBeNull();
    expect(mechanics.querySelector("#characterTrackers")).not.toBeNull();
    expect(imported.querySelector("#characterGuidance")?.hasAttribute("readonly")).toBe(true);
    expect(imported.querySelector("#characterUnclassifiedNotes")).not.toBeNull();
    expect(imported.querySelector("#organizeCharacterProfile")?.textContent).toContain("Organize notes with AI");
    expect(characterDialog.querySelector(".character-playable-context")?.textContent).toContain("Playable character");
    expect(managementDocument.querySelector("#world-author-overview #worldTitle")).not.toBeNull();
    expect(managementDocument.querySelector("#worldGenreToneDisclosure #worldGenre")).not.toBeNull();
    expect(managementDocument.querySelector("#worldGenreToneDisclosure #worldTone")).not.toBeNull();
    const ids = [...managementDocument.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);

    expect(managementScript).toContain("error.control = editor.querySelector('[data-character-field=\"value\"]')");
    expect(managementScript).toContain("if (disclosure) disclosure.open = true;");
    expect(managementScript).toContain("if (worldAuthorBusy) event.preventDefault();");
  });

  it("offers character generation only through an available default text model and never auto-saves it", () => {
    expect(managementScript).toContain('const provider = defaultProvider("text");');
    expect(managementScript).toContain('String(provider.defaultModel || "").trim()');
    expect(managementScript).toContain('elements.characterGenerator.classList.toggle("hidden", !available);');
    expect(managementScript).toContain("async function generateCharacterFromPrompt()");
    expect(managementScript).toContain("characterApi.worlds.generateCharacterPreview(");
    expect(managementScript).toContain("content: worldContentFromForm()");
    expect(managementScript).toContain("Character generated. Review every field, then add it to the world form.");
    const generator = managementScript.match(/async function generateCharacterFromPrompt\(\) \{[\s\S]*?\n\}/)?.[0] || "";
    expect(generator).not.toContain("persistWorldDraft(");
    expect(generator).toContain("elements.characterName.value = previousName;");
    expect(generator).toContain("elements.characterGuidance.value = previousGuidance;");
  });

  it("strips legacy overview guidance when saving version-5 drafts", () => {
    expect(managementScript).toContain("function worldOverviewWithoutLegacyCharacter(world = {})");
    expect(managementScript).toContain("delete overview.character;");
    expect(managementScript).toContain("const currentOverview = worldOverviewWithoutLegacyCharacter(current.world);");
    expect(managementScript).toContain("schemaVersion: 5");
    expect(managementScript).not.toContain("elements.worldCharacter.value");
    expect(managementScript).not.toContain("overview.character ||");
  });

  it("keeps character loading ordered and blocks campaigns for versions without a roster", () => {
    expect(managementHtml).toContain('id="worldCampaignReadiness"');
    expect(managementScript).toContain("let playableCharacterLoadSequence = 0;");
    expect(managementScript).toContain("let worldVersionCampaignReady = false;");
    expect(managementScript).not.toContain("worldCharacterLoadSequence");
    expect(managementScript).toContain("sequence === playableCharacterLoadSequence");
    expect(managementScript).toContain("worldVersionId === selectedWorldVersionId()");
    expect(managementScript).toContain("isCurrentWorldSelection(worldId, selectionEpoch)");
    expect(managementScript).toContain('worldVersionCampaignReady = hasReadinessAssessment ? response.readiness.ready : worldVersionCharacters.length > 0;');
    expect(managementScript).toContain('String(firstReadinessIssue?.message || "").trim()');
    expect(managementScript).toContain("function updateCampaignCreationAvailability()");
    expect(managementScript).toContain("elements.createCampaignModalBtn.disabled = !hasPublishedVersion || !worldVersionCampaignReady;");
    expect(managementScript).toContain("const session = campaignCreationDialogSession;");
    expect(managementScript).toContain("session?.characters?.some((character) => character.id === selectedCharacterId)");
    expect(managementScript).toContain("campaignCreationScopeIsCurrent(session) && session.ready && characterIsAvailable");
    expect(managementScript).toContain("!createCampaignSubmitting && !createCampaignCommitted");
    expect(managementScript).toContain("elements.confirmCreateCampaign.disabled = !canSubmit;");
    expect(managementScript).toContain("This world version is not campaign-ready; update the draft and publish a new version");
    expect(managementScript).toContain("if (!worldVersionCampaignReady) {");
  });

  it("keeps Provider Management dedicated to profiles and campaign provider assignments in World Management", () => {
    expect(providerHtml).toContain('class="card provider-card anchor-section provider-management"');
    expect(managementHtml).toContain('class="card world-library-card anchor-section world-management"');
    expect(providerHtml).toContain('id="providerIsDefault"');
    expect(providerHtml).toContain('id="providerTemperature"');
    expect(providerHtml).toContain('id="refreshProviderModels"');
    expect(managementHtml).toContain('id="providerModelDialog"');
    expect(managementHtml).toContain('id="providerModelPickerList"');
    expect(providerHtml).toContain('>Worker type');
    expect(providerHtml).toContain('id="providerSogniWorkerTypeNote"');
    expect(providerHtml).toContain('High-end GPU workers that generate images faster at a higher cost.');
    expect(managementHtml).not.toContain('id="providerDiscoveredModel"');
    expect(providerHtml).toContain('provider-model-settings');
    expect(providerHtml).toContain('title="Maximum combined prompt and response capacity.');
    expect(managementHtml).not.toContain('id="generationForm"');
    expect(managementHtml).not.toContain('id="storyAction"');
    expect(managementHtml).not.toContain("Generate next turn");
    expect(managementScript).not.toContain("async function generateTurn(event)");
    expect(providerHtml).toContain('id="providerProfileList"');
    expect(providerHtml).toContain('id="providerAdvancedSettings"');
    expect(providerHtml).toContain('id="providerRequestTimeoutMinutes"');
    expect(managementHtml).toContain('value="5"');
    expect(providerScript).toContain("requestTimeoutMs: Math.round(Number(elements.providerRequestTimeoutMinutes.value) * 60000)");
    expect(managementHtml).toContain('id="campaignTextProvider"');
    expect(managementHtml).toContain('id="campaignImageProvider"');
    expect(managementHtml).toContain('id="campaignStoryLengthProfile"');
    expect(managementHtml).toContain('id="campaignTurnControlStyle"');
    expect(managementHtml).toContain('id="newCampaignTurnControlStyle"');
    expect(managementHtml).toContain('value="flexible_action" selected>Game');
    expect(managementHtml).toContain('value="flexible_scene">Storyteller');
    expect(managementHtml).toContain('value="brief">Brief — 250–450 words');
    expect(managementHtml).toContain('value="extended">Extended — 1,200–2,000 words');
    expect(managementHtml).toContain('data-campaign-settings-group="story"');
    expect(managementScript).toContain('turnControlStyle: normalizedTurnControlStyle(elements.newCampaignTurnControlStyle.value)');
    expect(managementScript).toContain("function campaignSettingsSnapshot()");
    expect(managementScript).toContain("title:snapshot.title,status:snapshot.status");
    expect(managementScript).not.toContain("savedTurnControlStyle(snapshot.turnControlStyle, campaign.turnControlStyle)");
    const applyViewStart = managementScript.indexOf("function applyManagementView(hash");
    const applyViewEnd = managementScript.indexOf("\nfunction isManagementRouteHash", applyViewStart);
    const applyViewSource = managementScript.slice(applyViewStart, applyViewEnd);
    expect(applyViewSource).toContain("settingsBookmarkDestination(hash)");
    expect(applyViewSource).toContain('elements["world-library"].hidden = route.view !== "worlds";');
    expect(managementCss).toContain('body[data-management-view="dashboard"] .world-management');
    expect(managementCss).toContain('body[data-management-view="providers"] .world-management');
    expect(managementCss).toContain('body[data-management-view="worlds"] .provider-management');
    expect(managementScript).toContain('provider.isDefault');
    expect(managementScript).toContain('available.length === 1');
    expect(providerScript).toContain("async function refreshProviderModelsFromForm()");
    expect(managementScript).toContain('state.textContent = model.loaded ? "Active" : "Not active"');
    expect(managementScript).toContain("function profileModelValue(model)");
    expect(providerScript).toContain("function applySogniWorkerTypeOptions(model)");
    expect(providerScript).toContain('elements.providerSogniNetwork.addEventListener("change", applySogniWorkerAvailability)');
    expect(providerScript).toContain("async function openProviderModelPicker(forceRefresh = false)");
    expect(providerScript).toContain('elements.providerContextTokens.readOnly = true');
    expect(managementScript).toContain('method: "DELETE"');
    expect(managementScript).toContain('const hasBody = options.body !== undefined && options.body !== null');
    expect(providerScript).toContain("await ports.save(editingProviderId");
    expect(storyScript).not.toContain('/provider-text/generate');
    expect(storyScript).toContain('composition.workflow.submit');
    expect(managementHtml).not.toContain('value="text-embedding-nomic-embed-text-v1.5"');
    expect(managementScript).toContain('elements.embeddingModel.value = embeddingConfig.model ?? "";');
    expect(managementHtml).toContain('id="embeddingDocumentPrefix"');
    expect(managementHtml).toContain('id="embeddingQueryPrefix"');
    expect(managementHtml).toContain('id="embeddingModel" maxlength="500" readonly role="button" aria-haspopup="dialog" aria-controls="providerModelDialog"');
    expect(managementHtml).not.toContain('id="embeddingModels"');
    expect(managementScript).toContain("function populateEmbeddingProviderSelect()");
    expect(managementScript).toContain("const discoveredModels = discoveredEmbeddingModels");
    expect(managementScript).toContain("async function openEmbeddingModelPicker(forceRefresh = false)");
    expect(managementScript).toContain('elements.refreshProviderModelDialog.addEventListener("click", discoverEmbeddingModels)');
    expect(managementScript).toContain("Text fallback ·");
  });

  it("normalizes historical Auto preferences to Action before legacy settings and profiles render", () => {
    const normalize = managementFunction<(value: unknown) => string>("normalizedTurnControlStyle");

    expect(normalize("flexible_auto")).toBe("flexible_action");
    expect(normalize(undefined)).toBe("flexible_action");
    expect(normalize("flexible_scene")).toBe("flexible_scene");
  });

  it("preserves a legacy Auto style through an unrelated campaign title edit", async () => {
    const { document } = parseHTML(managementHtml);
    const api = vi.fn().mockResolvedValue({});
    const campaignMessage = vi.fn();
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const campaignTurnControlStyle = document.createElement("select");
    Object.defineProperty(campaignTurnControlStyle, "value", { value: "flexible_auto", writable: true, configurable: true });
    elements.campaignTurnControlStyle = campaignTurnControlStyle;
    const savedTurnControlStyle = managementFunction<(value: unknown, existingStyle: unknown) => string>("savedTurnControlStyle");
    const { saveSelectedCampaign } = managementFunctions<{
      normalizedTurnControlStyle: (value: unknown) => string;
      savedTurnControlStyle: (value: unknown, existingStyle: unknown) => string;
      saveSelectedCampaign: (event: { preventDefault: () => void }) => Promise<void>;
    }>(["normalizedTurnControlStyle", "saveSelectedCampaign"], {
      elements,
      api,
      campaignSaveInProgress: false,
      campaignSelectionRequest: 0,
      selectedCampaign: { id: "campaign-1", turnControlStyle: "flexible_auto", activeTurnNumber: 4, stateRevision: 7 },
      campaigns: [{ id: "campaign-1", turnControlStyle: "flexible_auto" }],
      savedTurnControlStyle,
      campaignSettingsSnapshot: () => ({ title: "Campaign", status: "active", textProviderProfileId: null, turnControlStyle: campaignTurnControlStyle.value, storyLengthProfile: "standard", storyContextBudgetTokens: 32000 }),
      campaignEditGuard: { markSaved: () => undefined, isDirty: () => false },
      renderCampaignSaveFeedback: () => undefined,
      campaignMessage,
      renderManagementCampaigns: () => undefined,
      renderDashboardCampaigns: () => undefined
    });

    await saveSelectedCampaign({ preventDefault: vi.fn() });

    expect(JSON.parse(api.mock.calls[0]?.[1].body)).toEqual({title:"Campaign",status:"active"});
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("keeps an action-only campaign locked while saving unrelated metadata", () => {
    const saveStyle = managementFunction<(value: unknown, existing: unknown) => string>("savedTurnControlStyle");
    expect(saveStyle("flexible_action", "action_only")).toBe("action_only");
    expect(saveStyle("flexible_scene", "action_only")).toBe("flexible_scene");
  });

  it("supports pasted exports while keeping Infinite Worlds world and story data separate", () => {
    expect(managementHtml).toContain('id="openClipboardImport"');
    expect(managementHtml).toContain('id="clipboardImportDialog"');
    expect(managementHtml).toContain('value="campaign_json">Infinite Quest .story JSON — world and story history');
    expect(managementHtml).toContain('value="world_json">Infinite Worlds world JSON — world details only');
    expect(managementHtml).toContain('value="story_text">Infinite Worlds matching story TXT — story history only');
    expect(managementScript).toContain("async function validateClipboardImport(event)");
    expect(managementScript).toContain("This JSON contains no story history—import the matching story TXT separately.");
    expect(managementScript).toContain("Infinite Worlds story TXT validated and ready to attach to the selected published world.");
  });

  it("exposes campaign resume and guarded campaign/world deletion", () => {
    expect(managementHtml).toContain("Upload a file or paste its copied contents.");
    expect(managementHtml).toContain("Infinite Worlds world JSON contains only world details");
    expect(managementHtml).toContain("Infinite Quest <code>.story</code>/campaign or world export");
    expect(managementHtml).toContain('id="loadCampaign"');
    expect(managementHtml).toContain('id="deleteCampaign"');
    expect(managementHtml).toContain('id="deleteWorld"');
    expect(managementHtml).toContain('id="deleteDialog"');
    expect(managementScript).toContain('window.location.assign("/story/" + encodeURIComponent(selectedCampaign.id));');
    expect(managementScript).toContain("Use “Load story” in Campaigns");
    expect(storyScript).toContain("async function resumePendingGeneration()");
    expect(storyScript).toContain("const resumed = await resumePendingGeneration();");
    expect(storyScript).toContain('const needsExplicitRecoveryDecision = state.generationRecovery?.status === "recoverable"');
    expect(storyScript).toContain('|| state.generationRecovery?.status === "failed";');
    expect(storyScript).toContain("if (!resumed && !needsExplicitRecoveryDecision && state.turns.length === 0 && !state.busy)");
    expect(managementScript).toContain("function parseImportJson(sourceText)");
    expect(managementScript).not.toContain("window.prompt");
  });

  it("offers an accessible copy-first cross-world campaign transfer", () => {
    expect(managementHtml).toContain('id="transferCampaign"');
    expect(managementHtml).toContain('id="transferCampaignDialog"');
    expect(managementHtml).toContain('aria-labelledby="transferCampaignTitleLabel"');
    expect(managementHtml).toContain('id="transferTargetWorld"');
    expect(managementHtml).toContain('id="transferTargetVersion"');
    expect(managementHtml).toContain("Leave the source campaign unchanged.");
    expect(managementHtml).toContain('id="transferWarningAcknowledgement"');
    expect(managementScript).toContain("async function previewCampaignTransfer()");
    expect(managementScript).toContain('/transfer-world/preview`');
    expect(managementScript).toContain('/transfer-world`');
    expect(managementScript).toContain('characterStrategy: "preserve_source"');
    expect(managementScript).toContain('stateStrategy: "preserve"');
    expect(managementScript).toContain('targetDefaultsPolicy: "retain_source"');
    expect(managementScript).toContain("expectedActiveTurnNumber: transferPreview.expectedActiveTurnNumber");
    expect(managementScript).toContain("expectedStateRevision: transferPreview.expectedStateRevision");
    expect(managementScript).toContain("sourceFingerprint: transferPreview.sourceFingerprint");
    expect(managementScript).toContain("idempotencyKey: transferIdempotencyKey");
    expect(managementScript).toContain("const worldSelectionIntentEpochAtStart = worldSelectionIntentEpoch;");
    expect(managementScript).toContain('loadWorlds("", { selectionIntentEpoch: worldSelectionIntentEpochAtStart })');
    expect(managementScript).toContain('loadCampaigns(result.targetCampaignId, { explicitPreselect: true })');
    expect(managementScript).toContain("the original remains unchanged");
    expect(managementCss).toContain(".transfer-finding[data-severity=\"blocking\"]");
  });

  it("deletes only an explicitly selected unused World version with a typed confirmation", () => {
    expect(managementHtml).toContain('id="deleteWorldVersion"');
    expect(managementHtml).toContain("Delete selected version");
    expect(managementHtml).toContain('id="deleteDialogDetails"');
    expect(managementScript).toContain("function explicitlySelectedWorldVersion()");
    expect(managementScript).toContain("function updateWorldVersionDeleteAvailability()");
    expect(managementScript).toContain("async function deleteSelectedWorldVersion()");
    expect(managementScript).toContain("expectedVersionNumber: version.versionNumber");
    expect(managementScript).toContain("Remaining versions keep their existing numbers; gaps are not renumbered or reused.");
    expect(managementScript).toContain("error.details?.blockers");
    expect(managementScript).toContain("await loadWorlds(worldId, { selectionIntentEpoch });");
    expect(managementScript).toContain("await loadCampaigns(selectedCampaignId);");
    expect(managementScript).toContain('elements.deleteWorldVersion.addEventListener("click", deleteSelectedWorldVersion);');
  });

  it("documents compression and locks only API-supplied context", () => {
    expect(managementHtml.match(/option value="(?:auto|full|balanced|compact|summary)" title=/g)).toHaveLength(5);
    expect(providerScript).toContain("providerContextTokens.readOnly = true");
    expect(providerScript).toContain("providerContextTokens.readOnly = false");
    expect(providerScript).toContain("did not advertise a context length");
    expect(managementScript).toContain('const textProvider = effectiveCampaignProvider("text")');
    expect(managementScript).toContain("clampedMemoryContextBudget(elements.budgetTokens.value)");
  });

  it("separates campaign illustrations from Chronicle context and collapses disabled image settings", () => {
    const illustrationSection = managementHtml.indexOf('id="campaignIllustrationSection"');
    const contextSection = managementHtml.indexOf('id="campaignContextSection"');
    const imageProvider = managementHtml.indexOf('id="campaignImageProvider"');
    expect(illustrationSection).toBeGreaterThan(-1);
    expect(contextSection).toBeGreaterThan(illustrationSection);
    expect(imageProvider).toBeGreaterThan(illustrationSection);
    expect(imageProvider).toBeLessThan(contextSection);
    expect(managementHtml).toContain('id="illustrationSettings" class="illustration-settings hidden" aria-hidden="true"');
    expect(managementScript).toContain('function renderIllustrationSettingsVisibility()');
    expect(managementScript).toContain('function syncIllustrationProviderAvailability(restoreSavedState = false)');
    expect(managementHtml).toContain('id="illustrationSourcePolicy"');
    expect(managementHtml).toContain('<option value="library_only">Library only</option>');
    expect(managementHtml).toContain('id="illustrationMatchingScope"');
    expect(managementHtml).toContain('id="illustrationConfidenceProfile"');
    expect(managementScript).toContain('elements.illustrationSourcePolicy.disabled = !selectedCampaign');
    expect(managementScript).toContain('function illustrationPolicyUsesProvider');
    expect(managementScript).not.toContain('writeCampaignSettings(api, campaignId, "behavior", { imageProviderProfileId:');
    expect(managementScript).toContain('elements.campaignImageProvider.value = config.providerProfileId || ""');
  });

  it("keeps segment prompt preferences editable when automatic illustrations are off", () => {
    expect(managementScript).toContain("const settingsVisible = Boolean(selectedCampaign);");
    expect(managementScript).toContain("const automaticIllustrationsActive = policy !== \"off\";");
    expect(managementScript).toContain("elements.illustrationSegmentPromptMode.disabled = !selectedCampaign;");
    expect(managementScript).toContain("elements.openIllustrationPromptEditor.disabled = !selectedCampaign || elements.illustrationSegmentPromptMode.value !== \"ai_refined\";");
    expect(managementScript).toContain("elements.previewIllustrationBackfill.disabled = !selectedCampaign || !automaticIllustrationsActive;");
  });

  it("shows durable semantic indexing progress, health, and story-provider context budgeting", () => {
    expect(managementHtml).toContain('id="semanticMemoryHealth"');
    expect(managementHtml).toContain('id="embeddingProgress" class="embedding-progress hidden"');
    expect(managementHtml).toContain('id="embeddingProgressBar"');
    expect(managementHtml).toContain('id="budgetTokensSource"');
    expect(managementScript).toContain("async function monitorEmbeddingJob(jobId, campaignId, monitorState, selectionRequest)");
    expect(managementScript).toContain("renderEmbeddingJobProgress(job)");
    expect(managementScript).toContain("await refreshCampaignMemoryMetrics(selectionRequest)");
    expect(managementScript).toContain("function applyStoryProviderContextBudget()");
    expect(managementScript).toContain("textProvider?.contextWindowTokens");
    expect(managementScript).toContain("text provider's available input space");
    expect(managementScript).not.toContain("applyEmbeddingModelContextBudget");
    expect(managementScript).not.toContain("modelContextTokens - 512");
  });

  it("keeps semantic indexing monitors isolated across same-campaign selection epochs", async () => {
    const campaignId = "11111111-1111-4111-8111-111111111111";
    const api = vi.fn(async () => ({ status: "completed", progress: { totalParents: 4, processedParents: 4 } }));
    const renderEmbeddingJobProgress = vi.fn();
    const refreshCampaignMemoryMetrics = vi.fn(async () => null);
    const embeddingJobMonitors = new Map();
    const functions = managementFunctions<{
      ensureEmbeddingJobProgress: (jobId: string, id: string, selectionRequest: number) => Promise<unknown>;
    }>(["monitorEmbeddingJob", "ensureEmbeddingJobProgress"], {
      api,
      embeddingJobMonitors,
      campaignSelectionRequest: 2,
      selectedCampaign: { id: campaignId },
      renderEmbeddingJobProgress,
      refreshCampaignMemoryMetrics,
      embeddingPollDelay: async () => undefined,
      elements: { embeddingStatus: { className: "status", textContent: "" } }
    });

    const staleEpoch = functions.ensureEmbeddingJobProgress("job-1", campaignId, 1);
    expect(embeddingJobMonitors.has(`${campaignId}:1`)).toBe(true);
    const currentEpoch = functions.ensureEmbeddingJobProgress("job-2", campaignId, 2);
    expect(embeddingJobMonitors.has(`${campaignId}:2`)).toBe(true);
    await expect(staleEpoch).resolves.toBeNull();
    await currentEpoch;

    expect(api).toHaveBeenCalledTimes(1);
    expect(renderEmbeddingJobProgress).toHaveBeenCalledTimes(1);
    expect(refreshCampaignMemoryMetrics).toHaveBeenCalledWith(2);
    expect(embeddingJobMonitors.size).toBe(0);
  });

  it("exposes the shared Semantic Retrieval contract and safe health projection", () => {
    expect(managementHtml).toContain("Semantic Retrieval");
    expect(managementHtml).toContain('id="embeddingRetrievalImplementation"');
    expect(managementHtml).toContain('<option value="legacy_hybrid">Legacy hybrid</option>');
    expect(managementHtml).toContain('<option value="chunked_hybrid">Chunked hybrid</option>');
    expect(managementHtml).toContain('id="embeddingRetrievalShadowEnabled"');
    expect(managementHtml).toContain("Chronicle local memory remains available when semantic retrieval is off.");
    expect(managementHtml).toContain('id="reindexEmbeddings"');
    expect(managementHtml).toContain('id="reindexMemory" class="button secondary" type="button" title="Reconstruct derived Chronicle memories');
    expect(managementHtml).toContain('id="reindexEmbeddings" class="button secondary" type="button" title="Re-run the legacy memory-vector embedding job');
    expect(managementHtml).toContain('id="saveEmbeddingConfig" class="button primary" type="submit" title="Save these Semantic Retrieval settings');
    expect(managementScript).toContain('/memory/embeddings/reindex`');
    expect(managementScript).toContain('/memory/context-preview?${parameters}`');
    expect(managementScript).toContain('/memory/reindex`');

    const healthView = managementFunction<(health: Record<string, unknown>) => Record<string, string>>("semanticRetrievalHealthView");
    const expectedLabels = {
      chronicle_available: "Chronicle available",
      semantic_disabled: "Semantic Retrieval off",
      indexing: "Indexing",
      healthy: "Ready",
      partially_indexed: "Partially indexed",
      provider_degraded: "Provider degraded",
      provider_unavailable: "Provider unavailable",
      fallback_active: "Fallback active",
      chunk_protocol_outdated: "Chunk protocol outdated",
      rebuild_required: "Rebuild required"
    };
    for (const [status, label] of Object.entries(expectedLabels)) {
      expect(healthView({ status, coveragePercent: 42, fallbackCode: null })).toMatchObject({ status, label });
    }
    expect(healthView({ status: "fallback_active", coveragePercent: 42, fallbackCode: "provider_unavailable" })).toMatchObject({
      fallbackLabel: "provider unavailable",
      coverageLabel: "42% compatible vector coverage"
    });
    expect(healthView({ status: "fallback_active", coveragePercent: 42, fallbackCode: "<credential>" })).toMatchObject({ fallbackLabel: "Unavailable" });
  });

  it("projects legacy embed_campaign progress through the shared health view", () => {
    const healthView = managementFunction<(health: Record<string, unknown>) => Record<string, string>>("semanticRetrievalHealthView");

    expect(healthView({
      jobStatus: "running",
      progress: { embedded: 7, total: 11, skipped: 2 }
    }).jobLabel).toBe("Running · 7 of 11 memories · 2 skipped");
  });

  it("sends retrieval selection through the shared embedding configuration payload", () => {
    const payload = managementFunction<(values: Record<string, unknown>) => Record<string, unknown>>("embeddingConfigPayload");
    expect(payload({
      enabled: true,
      providerProfileId: "provider-1",
      model: "embed-model",
      batchSize: "24",
      documentPrefix: "document: ",
      queryPrefix: "query: ",
      retrievalImplementation: "chunked_hybrid",
      retrievalShadowEnabled: true
    })).toEqual({
      enabled: true,
      providerProfileId: "provider-1",
      model: "embed-model",
      batchSize: 24,
      documentPrefix: "document: ",
      queryPrefix: "query: ",
      retrievalImplementation: "chunked_hybrid",
      retrievalShadowEnabled: true
    });
    expect(storyScript).toContain('memory: "Semantic retrieval"');
  });

  it("describes Semantic Retrieval disablement without claiming retained rollback vectors are deleted", () => {
    expect(managementScript).toContain("Semantic Retrieval disabled. Chronicle local lexical retrieval remains available; retained legacy embeddings remain available for rollback.");
    expect(managementScript).not.toContain("Semantic retrieval disabled and derived vectors removed");
  });

  it("preserves an eligible configured text fallback when no embedding provider exists", () => {
    expect(managementScript).toContain('const selectedTextProvider = textProviders.find((provider) => provider.id === current);');
  });

  it("requires an explicit eligible provider when a configured text fallback coexists with embedding providers", () => {
    expect(managementScript).toContain('Configured text provider is no longer eligible · ${configuredTextProvider.name}');
    expect(managementScript).toContain("configuredOption.disabled = true");
    expect(managementScript).toContain('elements.embeddingProvider.value = ""');
    expect(managementScript).toContain("Choose an eligible embedding provider before enabling Semantic Retrieval.");
  });

  it("preserves a disabled configured embedding provider instead of selecting an enabled default", async () => {
    const functionNames = ["providerTypeLabel", "enabledProviders", "defaultProvider", "effectiveCampaignProvider", "populateEmbeddingProviderSelect"];
    const functionSource = functionNames.map((name) => {
      const start = managementScript.indexOf(`function ${name}(`);
      const end = managementScript.indexOf("\nfunction ", start + 1);
      if (start < 0 || end < 0) throw new Error(`Unable to locate management function ${name}.`);
      return managementScript.slice(start, end);
    }).join("\n");
    const loadStart = managementScript.indexOf("async function loadEmbeddingConfig(");
    const loadEnd = managementScript.indexOf("\nfunction ", loadStart + 1);
    if (loadStart < 0 || loadEnd < 0) throw new Error("Unable to locate loadEmbeddingConfig.");
    const source = `${functionSource}\n${managementScript.slice(loadStart, loadEnd)}`;
    class TestOption {
      disabled = false;
      constructor(public text: string, public value: string, public defaultSelected = false, public selected = false) {}
    }
    const select = {
      value: "",
      options: [] as TestOption[],
      replaceChildren(...options: TestOption[]) { this.options = options; },
      append(...options: TestOption[]) { this.options.push(...options); }
    };
    const elements = {
      embeddingProvider: select,
      embeddingEnabled: { checked: false },
      embeddingRetrievalImplementation: { value: "" },
      embeddingRetrievalShadowEnabled: { checked: false },
      embeddingModel: { value: "", disabled: false },
      embeddingDocumentPrefix: { value: "" },
      embeddingQueryPrefix: { value: "" },
      embeddingBatchSize: { value: "" },
      reindexEmbeddings: { disabled: false },
      discoverEmbeddingModels: { disabled: false },
      embeddingStatus: { className: "", textContent: "" }
    };
    const run = Function(
      "providers", "elements", "Option", "api",
      `const selectedCampaign={id:"campaign-1"}; let campaignSelectionRequest=0; let embeddingConfig=null; let discoveredEmbeddingModels=[]; ${source}; return loadEmbeddingConfig().then(() => elements.embeddingProvider);`
    ) as (providers: unknown[], elements: unknown, Option: unknown, api: unknown) => Promise<typeof select>;
    const config = {
      enabled: true,
      providerProfileId: "embed-disabled",
      model: "embed-model",
      batchSize: 8,
      documentPrefix: null,
      queryPrefix: null,
      retrievalImplementation: "legacy_hybrid",
      retrievalShadowEnabled: false
    };
    const actual = await run([
      { id: "embed-disabled", name: "Disabled original", providerType: "openai_compatible", providerRole: "embedding", enabled: false },
      { id: "embed-default", name: "Enabled default", providerType: "openai_compatible", providerRole: "embedding", enabled: true, isDefault: true }
    ], elements, TestOption, async () => config);

    expect(actual.value).toBe("");
    expect(actual.options.map(({ text, value, disabled, selected }) => ({ text, value, disabled, selected }))).toEqual([
      { text: "Choose an eligible embedding provider", value: "", disabled: true, selected: true },
      { text: "Configured provider is no longer eligible · Disabled original", value: "embed-disabled", disabled: true, selected: false },
      { text: "Enabled default · openai_compatible · default", value: "embed-default", disabled: false, selected: false }
    ]);
  });

  it("shows provider-reported turn and campaign costs without adding a reporting page", () => {
    expect(storyScript).toContain('class="pill turn-cost-pill"');
    expect(storyScript).toContain("formatReportedCost(turn.reportedCost)");
    expect(managementHtml).toContain('id="campaignCostSection"');
    expect(managementHtml).toContain('id="campaignCostMetrics"');
    expect(managementScript).toContain("async function refreshCampaignCostSummary(");
    expect(managementScript).toContain("/cost-summary");
    expect(managementScript).toContain("No provider-reported cost data");
    expect(managementScript).toContain("text generation");
    expect(managementScript).toContain("image generation");
    expect(managementScript).toContain("function modelPricingLabel(model)");
    expect(managementHtml).not.toMatch(/cost tracking page/i);
  });

  it("ignores a cost summary that completes after its captured section request is aborted", async () => {
    const { document } = parseHTML(managementHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
    const request = deferred<{ hasReportedCosts: boolean; totals: Array<{ amount: string; currency: string }> }>();
    const campaignId = "11111111-1111-4111-8111-111111111111";
    const api = vi.fn(() => request.promise);
    const functions = managementFunctions<{
      refreshCampaignCostSummary: (selectionEpoch: number, signal: AbortSignal) => Promise<unknown>;
    }>(["refreshCampaignCostSummary", "appendCostMetric"], {
      selectedCampaign: { id: campaignId },
      campaignSelectionRequest: 9,
      elements,
      api,
      document,
      number: String,
      money: (amount: string, currency: string) => `${currency} ${amount}`
    });
    const signalController = new AbortController();
    const costSection = elements.campaignCostSection as HTMLElement;
    const costMetrics = elements.campaignCostMetrics as HTMLElement;
    costSection.classList.add("hidden");
    const loading = functions.refreshCampaignCostSummary(9, signalController.signal);
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(`/api/v1/campaigns/${campaignId}/cost-summary`, { signal: signalController.signal }));

    signalController.abort();
    request.resolve({ hasReportedCosts: true, totals: [{ amount: "10.00", currency: "USD" }] });
    await loading;

    expect(costSection.classList.contains("hidden")).toBe(true);
    expect(costMetrics.childElementCount).toBe(0);
  });

  it("uses one world authoring modal and defers durable covers until the draft is saved", () => {
    expect(managementHtml.match(/id="worldAuthorDialog"/g)).toHaveLength(1);
    expect(managementHtml).toContain('id="worldAuthorSteps"');
    expect(managementHtml).toContain('data-world-author-step="review"');
    expect(managementHtml).toContain('id="worldAuthorPublishedReadiness"');
    expect(managementHtml).toContain('id="worldAuthorStatus" class="status" role="status" aria-live="polite" tabindex="-1"');
    expect(managementScript).toContain("function renderWorldAuthorChecklist()");
    expect(managementScript).toContain("Lore fields are optional guidance.");
    expect(managementScript).toContain("function setWorldAuthorSaveControlsBusy(session, busy)");
    expect(managementScript).toContain("Retry server assessment");
    expect(managementScript).toContain("current draft changes have not been assessed");
    expect(managementHtml).not.toContain('id="newWorldTitle"');
    expect(managementHtml).not.toContain('id="newWorldGenerateCover"');
    expect(managementHtml).toContain('id="worldCoverPreview"');
    expect(managementHtml).toContain('id="worldCoverPrompt"');
    expect(managementHtml).toContain('id="worldCoverLibraryMode"');
    expect(managementScript).toMatch(/async function applyWorldCoverChoice\(worldId, selectionIntentEpoch\)/);
    expect(managementScript).toContain("async function monitorWorldCoverJob(jobId, worldId)");
    expect(managementScript).toContain("async function resumeWorldCoverJob(worldId, sequence)");
    expect(managementScript).toContain('/api/v1/worlds/${worldId}/cover-job');
    expect(managementScript).toContain("sequence !== worldCoverJobPollSequence");
    expect(managementScript).toContain("Open Edit draft to retry.");
    expect(managementScript).toContain("/cover-asset`");
    expect(managementScript).toContain("/cover`");
  });

  it("uses a searchable status-filtered carousel and keeps versioning on the management page", () => {
    expect(managementHtml).toContain('id="managementWorldSearch"');
    expect(managementHtml).toContain('id="managementWorldFilters"');
    expect(managementHtml).toContain('data-world-filter="all" aria-pressed="true"');
    expect(managementHtml).toContain('id="worldManagementCarousel"');
    expect(managementHtml).toContain('id="worldSelectionPanel"');
    expect(managementHtml).toContain('id="editWorldDraft"');
    expect(managementHtml.indexOf('id="worldAuthorDialog"')).toBeGreaterThan(managementHtml.indexOf('id="worldSelectionPanel"'));
    expect(managementScript).toContain("function renderManagementWorlds()");
    expect(managementScript).toContain("function createManagementWorldCard(world, card = null)");
    const cardStart = managementScript.indexOf("function createManagementWorldCard(world, card = null)");
    const cardEnd = managementScript.indexOf("\nfunction clearWorldCollectionFilters()", cardStart);
    const cardSource = managementScript.slice(cardStart, cardEnd);
    expect(cardSource).toContain('acceptManagementRoute(managementSelectionHash("worlds", "world", world.id)');
    expect(cardSource).toContain("UUID_ROUTE_PATTERN.test(String(world.id || \"\"))");
    expect(managementScript).toContain('openWorldAuthor("edit")');
  });

  it("generates complete create-mode previews without creating a world", () => {
    expect(managementHtml).toContain('id="worldGenerator" class="character-generator"');
    expect(managementHtml).toContain('id="worldGeneratorPrompt"');
    expect(managementHtml).toContain('id="worldGeneratorProgressContainer"');
    expect(managementHtml).toContain('id="worldGeneratorProgressBar"');
    expect(managementScript).toContain('elements.worldGenerator.classList.toggle("hidden", mode !== "create");');
    expect(managementScript).toContain('elements.worldGeneratorProgressContainer.classList.remove("hidden");');
    expect(managementScript).toContain('api("/api/v1/worlds/generate-preview"');
    expect(managementScript).toContain("authoritativeCreateCompleted");
    const generator = managementScript.match(/async function generateWorldFromPrompt\(\) \{[\s\S]*?\n\}/)?.[0] || "";
    expect(generator).not.toContain('api("/api/v1/worlds",');
    expect(generator).toContain("Generating world structure and character seeds…");
    expect(generator).toContain("Generating the world, then building each playable character…");
    expect(generator).not.toContain("Generating a complete world and playable-character roster…");
  });

  it("renders bounded generated-world issue guidance and preserves the correlation ID", () => {
    const failureMessage = managementFunction<(error: {
      message: string;
      details?: { code?: string; issues?: unknown[] };
    }) => string>("worldGenerationFailureMessage");
    const error = {
      message: "The text provider did not return a complete world. Correlation ID: request-123.",
      details: {
        code: "incomplete_generated_world",
        issues: [
          { path: "world.genre", message: "Generated genre is required.", value: "PRIVATE_LORE" },
          { path: "world.tone", message: "Generated tone is required." },
          { path: "world.premise", message: "Generated premise is required." },
          { path: "playableCharacters", message: "Three or four complete characters are required." },
          { path: "world.rules", message: "Generated rules are required." }
        ]
      }
    };

    const message = failureMessage(error);

    expect(message).toContain("Correlation ID: request-123.");
    expect(message).toContain("world.genre: Generated genre is required.");
    expect(message).toContain("playableCharacters: Three or four complete characters are required.");
    expect(message).not.toContain("world.rules");
    expect(message).not.toContain("PRIVATE_LORE");
  });

  it("uses generated-world issue guidance for prompt generation and CYOA import failures", () => {
    const generator = managementScript.match(/async function generateWorldFromPrompt\(\) \{[\s\S]*?\n\}/)?.[0] || "";
    const importer = managementScript.match(/async function importStory\(\) \{[\s\S]*?\n\}/)?.[0] || "";

    expect(generator).toContain("worldGenerationFailureMessage(error)");
    expect(importer).toContain("worldGenerationFailureMessage(error)");
  });

  it("places infrequent imports after the campaign workspace", () => {
    expect(managementHtml.indexOf('id="campaigns"')).toBeLessThan(managementHtml.indexOf('aria-labelledby="import-title"'));
  });

  it("tracks durable Story Engine phases and renders live phase detail", () => {
    expect(storyScript).toContain('{ id: "queued", label: "Queued" }');
    expect(storyScript).toContain('{ id: "prepare", label: "Reading state" }');
    expect(storyScript).toContain('{ id: "mechanics", label: "Resolving action" }');
    expect(storyScript).toContain('{ id: "scene", label: "Writing scene" }');
    expect(storyScript).toContain('{ id: "finalize", label: "Saving turn" }');
    expect(storyScript).toContain("updateGenerationProgress(job)");
  });

  it("asks whether an earlier turn should rewind or create a separate campaign", () => {
    expect(storyHtml).toContain('id="branchStoryDialog"');
    expect(storyHtml).toContain('value="reset" class="primary"');
    expect(storyHtml).toContain('value="copy" class="accent"');
    expect(storyScript).toContain('function promptBranchOrReset(turnNumber)');
    expect(storyScript).toContain('apiClient.campaigns.rewind(state.campaignId');
    expect(storyScript).toContain('import { branchCampaignFromTurn } from "./story-routing.js";');
    expect(storyScript).toContain('await branchCampaignFromTurn(state.campaignId, branchDlg._targetTurnNumber, apiClient.campaigns.branch);');
    expect(managementScript).toContain('window.location.assign("/story/" + encodeURIComponent(selectedCampaign.id));');
    expect(storyScript).toContain('async function resumePendingGeneration()');
  });

  it("uses authoritative server-side rewind for undo and retry without client-side fallback import", () => {
    expect(storyScript).toContain('async function undoLatest()');
    expect(storyScript).toContain('async function retryLatest()');
    expect(storyScript).toContain('expectedCurrentTurnNumber: currentTurnNumber');
    expect(storyScript).toContain('operationKind: "replace_latest"');
    expect(storyScript).not.toContain("client-side fallback import");
  });

  it("configures segmented illustrations and previews historical generation cost", () => {
    expect(managementHtml).toContain('id="illustrationSegmentWordCount"');
    expect(managementHtml).toContain('id="illustrationImagesPerSegment"');
    expect(managementHtml).toContain('id="illustrationSegmentPromptMode"');
    expect(managementHtml).toContain('id="previewIllustrationBackfill"');
    expect(managementHtml).toContain('id="previewIllustrationRebuild"');
    expect(managementScript).toContain("async function confirmIllustrationBackfill(mode)");
    expect(managementScript).toContain("/illustration-backfill/preview");
    expect(managementScript).toContain("expectedConfigUpdatedAt");
    expect(managementScript).toContain("Only turns without an active segment set will be queued.");
  });

  it("previews and commits one standalone Campaign Archive without uploading it twice", () => {
    expect(managementHtml).toContain('id="importSourceType"');
    expect(managementHtml).toContain('<option value="auto">Detect world, campaign, or Infinite Worlds content</option>');
    expect(managementHtml).toContain('<option value="campaign_archive">Campaign backup (.zip)</option>');
    expect(managementHtml).toContain("one standalone campaign with its attached world and original images");
    expect(managementHtml).toContain("provider profiles and credentials remain excluded");
    expect(managementHtml).toContain('role="status" aria-live="polite"');
    expect(managementScript).toContain('"/api/v1/imports/campaign-archive/preview"');
    expect(managementScript).toContain('"/api/v1/imports/campaign-archive"');
    expect(managementScript).toContain('previewToken: selectedImport.previewToken');
    expect(managementScript).toContain('accepted turns');
    expect(managementScript).toContain('Chronicle memories');
    expect(managementScript).toContain('original images');
    expect(managementScript).toContain('selected character');
    expect(managementScript).toContain('Provider profiles and credentials are excluded');
    expect(managementScript).toContain('archive-preview-stale');
    expect(managementScript).toContain('function previewImportSource(');
    expect(managementScript).toContain('function validateClipboardImport(');
    const archiveCommitStart = managementScript.indexOf('else if (selectedImport.kind === "campaign_archive")');
    const archiveCommitEnd = managementScript.indexOf("\n    } else {", archiveCommitStart);
    const campaignArchiveCommit = managementScript.slice(archiveCommitStart, archiveCommitEnd);
    expect(campaignArchiveCommit).toContain("previewToken: selectedImport.previewToken");
    expect(campaignArchiveCommit).not.toContain("FormData");
  });

  it("keeps Campaign Archive previews current, recoverable, and safely refreshable", () => {
    expect(managementHtml).toContain('id="previewCampaignArchiveAgain"');
    expect(managementHtml).toContain("Preview again");
    const archivePreviewStart = managementScript.indexOf("async function previewCampaignArchive(file)");
    const archivePreviewEnd = managementScript.indexOf("\nasync function refreshCampaignArchivePreview()", archivePreviewStart);
    const archivePreview = managementScript.slice(archivePreviewStart, archivePreviewEnd);
    expect(archivePreview).toContain("campaignArchivePreviewSequence");
    expect(archivePreview).toContain("campaignArchivePreviewAbortController");
    expect(archivePreview).toContain("signal: abortController.signal");
    expect(archivePreview).toContain("isCampaignArchivePreviewCurrent(previewSequence, file, destination)");
    expect(managementScript).toContain("sameCampaignArchiveDestination(destination, campaignArchiveDestination())");
    const sourceChangeStart = managementScript.indexOf('elements.importSourceType.addEventListener("change"');
    const sourceChangeEnd = managementScript.indexOf("\nelements.infiniteWorldsKind", sourceChangeStart);
    const sourceChange = managementScript.slice(sourceChangeStart, sourceChangeEnd);
    expect(sourceChange).toContain("const sourceRefreshSequence = beginCampaignImportRefresh();");
    expect(sourceChange.indexOf("beginCampaignImportRefresh()")).toBeLessThan(sourceChange.indexOf("previewImportFile(selectedFile)"));
    expect(managementScript).toContain("Campaign Archive imports require a .zip backup.");
    const importFileStart = managementScript.indexOf("async function previewImportFile(file)");
    const importFileEnd = managementScript.indexOf("\nfunction clipboardGuidance", importFileStart);
    expect(importFileStart).toBeGreaterThan(-1);
    expect(importFileEnd).toBeGreaterThan(importFileStart);
    const importFileSource = managementScript.slice(importFileStart, importFileEnd);
    const invalidArchiveCondition = importFileSource.indexOf('if (archiveSource && !lowerName.endsWith(".zip"))');
    expect(invalidArchiveCondition).toBeGreaterThan(-1);
    const invalidArchiveClear = importFileSource.indexOf("clearCampaignArchivePreview();", invalidArchiveCondition);
    const invalidArchiveThrow = importFileSource.indexOf('throw new Error("Campaign Archive imports require a .zip backup.")', invalidArchiveClear);
    expect(invalidArchiveClear).toBeGreaterThan(-1);
    expect(invalidArchiveThrow).toBeGreaterThan(invalidArchiveClear);
    expect(managementScript).toContain("handleCampaignImportRefreshError");
    const destinationChangeStart = managementScript.indexOf('elements.campaignImportDestination.addEventListener("change"');
    const destinationChangeEnd = managementScript.indexOf("\nelements.importBrowserState", destinationChangeStart);
    const destinationChange = managementScript.slice(destinationChangeStart, destinationChangeEnd);
    expect(destinationChange).toContain("refresh.catch((error) => handleCampaignImportRefreshError(error, refreshSequence))");
    expect(managementScript).toContain("elements.previewCampaignArchiveAgain.addEventListener");
    expect(managementScript).toContain("Your file is still selected; preview it again before importing.");
  });

  it("routes auto-mode .story archive rejection to portable refresh while retrying recognized archives", () => {
    const filePreviewStart = managementScript.indexOf("async function previewImportFile(file)");
    const filePreviewEnd = managementScript.indexOf("\nfunction clipboardGuidance", filePreviewStart);
    const filePreview = managementScript.slice(filePreviewStart, filePreviewEnd);
    expect(filePreview).toContain('campaignArchiveErrorCode(error) === "archive-format-unrecognized"');
    expect(filePreview).toContain('await previewImportSource(file.name, sourceText, elements.infiniteWorldsKind.value, "file");');
    const archiveFileStart = managementScript.indexOf("function campaignArchiveFileSelected()");
    const archiveFileEnd = managementScript.indexOf("\nfunction clearCampaignArchivePreview()", archiveFileStart);
    const archiveFilePredicate = managementScript.slice(archiveFileStart, archiveFileEnd);
    expect(archiveFilePredicate).toContain('selectedImportSource?.sourceKind === "campaign_archive"');
    expect(archiveFilePredicate).not.toContain('endsWith(".story")');
    const importRefreshStart = managementScript.indexOf("async function refreshCampaignImportPreview()");
    const importRefreshEnd = managementScript.indexOf("\nfunction campaignImportRequest", importRefreshStart);
    const importRefresh = managementScript.slice(importRefreshStart, importRefreshEnd);
    expect(importRefresh).toContain("if (campaignArchiveImportActive())");
    expect(importRefresh).toContain("await refreshPortableCampaignPreview();");
    const retryStart = managementScript.indexOf('elements.previewCampaignArchiveAgain.addEventListener("click"');
    const retryEnd = managementScript.indexOf("\nelements.worldSearch", retryStart);
    const retryHandler = managementScript.slice(retryStart, retryEnd);
    expect(retryHandler).toContain("campaignArchiveFileSelected()");
    expect(retryHandler).toContain("previewCampaignArchive(selectedFile)");
  });

  it("preserves archive errors named by the API helper for fallback and stale recovery", () => {
    const errorCodeSource = managementScript.match(/function campaignArchiveErrorCode\(error\) \{[\s\S]*?\n\}/)?.[0];
    expect(errorCodeSource).toBeTruthy();
    const campaignArchiveErrorCode = new Function(`${errorCodeSource}; return campaignArchiveErrorCode;`)();
    expect(campaignArchiveErrorCode({ name: "archive-format-unrecognized" })).toBe("archive-format-unrecognized");
    expect(campaignArchiveErrorCode({ name: "archive-preview-stale" })).toBe("archive-preview-stale");

    const archivePreviewStart = managementScript.indexOf("async function previewCampaignArchive(file)");
    const archivePreviewEnd = managementScript.indexOf("\nasync function refreshCampaignArchivePreview()", archivePreviewStart);
    const archivePreview = managementScript.slice(archivePreviewStart, archivePreviewEnd);
    expect(archivePreview).toContain('error.name = payload.error || "ApiError"');

    const filePreviewStart = managementScript.indexOf("async function previewImportFile(file)");
    const filePreviewEnd = managementScript.indexOf("\nfunction clipboardGuidance", filePreviewStart);
    const filePreview = managementScript.slice(filePreviewStart, filePreviewEnd);
    expect(filePreview).toContain('campaignArchiveErrorCode(error) === "archive-format-unrecognized"');
    expect(filePreview).toContain('await previewImportSource(file.name, sourceText, elements.infiniteWorldsKind.value, "file");');

    const importStoryStart = managementScript.indexOf("async function importStory()");
    const importStoryEnd = managementScript.indexOf("\nasync function importBrowserState", importStoryStart);
    const importStory = managementScript.slice(importStoryStart, importStoryEnd);
    expect(importStory).toContain('campaignArchiveErrorCode(error) === "archive-preview-stale"');
    expect(importStory).toContain('elements.previewCampaignArchiveAgain.classList.remove("hidden")');
  });

  it("clears a successfully consumed Campaign Archive import", () => {
    const importStoryStart = managementScript.indexOf("async function importStory()");
    const importStoryEnd = managementScript.indexOf("\nasync function importBrowserState", importStoryStart);
    const importStory = managementScript.slice(importStoryStart, importStoryEnd);
    const archiveCommitStart = importStory.indexOf('else if (selectedImport.kind === "campaign_archive")');
    const archiveCommitEnd = importStory.indexOf("\n    } else {", archiveCommitStart);
    const campaignArchiveCommit = importStory.slice(archiveCommitStart, archiveCommitEnd);
    expect(campaignArchiveCommit).toContain("selectedImport = null;");
    expect(campaignArchiveCommit).toContain('elements.previewCampaignArchiveAgain.classList.add("hidden")');
    expect(campaignArchiveCommit).toContain("elements.importStory.disabled = true;");
  });

  it("saves prompt overrides without a compatibility checkbox", () => {
    expect(promptHtml).not.toContain("promptLibraryCompatibilityAcknowledgement");
    expect(promptHtml).not.toContain("I acknowledge this exact prompt must produce the required shape.");
    expect(promptScript).not.toContain("Acknowledge the required output shape before saving this prompt.");
    expect(promptScript).not.toContain("compatibilityAcknowledgement");
    expect(promptHtml).toContain("promptLibraryRequiredShape");
  });

  it("flags an unacknowledged prompt override and stays quiet for an acknowledged one", () => {
    const { document } = parseHTML(promptHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, any>;
    const baseTemplate = { key: "story_system", title: "Story writer", category: "Story Engine", description: "", variables: [], maxLength: 10000, campaignOverrideAllowed: true,
      effectiveSource: "application", effectiveContent: "Saved instructions", compatibility: { acknowledged: true, requiredShapeVersion: "v2", requiredShapePreview: "{}" } };
    const harness = (template: typeof baseTemplate) => managementFunctions<{ renderPromptLibrary: (load?: boolean) => void }>(
      ["renderPromptLibrary", "syncMutationControls"], {
        mutationPending: false,
        document, elements, promptLibrary: { templates: [template] }, promptLibraryCategory: "All", selectedPromptTemplateKey: template.key,
        promptLibrarySelectedTemplate: () => template, syncPromptLibraryCampaigns: () => {}, promptLibraryCampaignId: () => "",
        promptLibraryEditorContext: "", promptLibraryEditorBaseline: "", renderPromptLibraryDirtyState: () => {}, promptLibraryPreviewVisible: false,
        requestAnimationFrame: () => {}
      });

    harness(baseTemplate).renderPromptLibrary(true);
    expect(elements.promptLibraryCompatibilityCopy.textContent).not.toContain("Save it again before generation can use it.");

    const unacknowledged = { ...baseTemplate, compatibility: { ...baseTemplate.compatibility, acknowledged: false } };
    harness(unacknowledged).renderPromptLibrary(true);
    expect(elements.promptLibraryCompatibilityCopy.textContent).toContain("Save it again before generation can use it.");
  });

  it("resets unsaved prompt edits when renderPromptLibrary loads with fresh data", () => {
    const { document } = parseHTML(promptHtml);
    const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, any>;
    const template = { key: "story_system", title: "Story writer", category: "Story Engine", description: "", variables: [], maxLength: 10000, campaignOverrideAllowed: true,
      effectiveSource: "application", effectiveContent: "Saved instructions", compatibility: { acknowledged: true, requiredShapeVersion: "v2", requiredShapePreview: "{}" } };
    const functions = managementFunctions<{ renderPromptLibrary: (load?: boolean) => void }>(
      ["renderPromptLibrary", "syncMutationControls"], {
        mutationPending: false,
        document, elements, promptLibrary: { templates: [template] }, promptLibraryCategory: "All", selectedPromptTemplateKey: template.key,
        promptLibrarySelectedTemplate: () => template, syncPromptLibraryCampaigns: () => {}, promptLibraryCampaignId: () => "",
        promptLibraryEditorContext: "", promptLibraryEditorBaseline: "", renderPromptLibraryDirtyState: () => {}, promptLibraryPreviewVisible: false,
        requestAnimationFrame: () => {}
      });
    functions.renderPromptLibrary(true);
    expect(elements.promptLibraryContent.value).toBe("Saved instructions");
    elements.promptLibraryContent.value = "Changed instructions";
    functions.renderPromptLibrary(true);
    expect(elements.promptLibraryContent.value).toBe("Saved instructions");
  });
});

function managementAsyncFunctionSource(name: string) {
  const start = managementScript.indexOf(`function ${name}(`);
  const definitionStart = managementScript.slice(start - 6, start) === "async " ? start - 6 : start;
  const next = /\n(?:async )?function /.exec(managementScript.slice(start + 1));
  const end = next ? start + 1 + next.index : -1;
  if (start < 0 || end < 0) throw new Error(`Unable to locate management function ${name}.`);
  return managementScript.slice(definitionStart, end);
}

function campaignMigrationHarness(initialCampaign: Record<string, unknown>, targetVersionId: string, detail: Promise<Record<string, unknown>>) {
  const elements = { campaignWorldVersion: { value: targetVersionId }, migrateCampaign: { disabled: false } };
  const detailEpochs = new Map<string, number>();
  const getDashboardWorldDetails = vi.fn((worldId: string) => {
    detailEpochs.set(worldId, (detailEpochs.get(worldId) || 0) + 1);
    return detail;
  });
  const isDashboardWorldDetailRequestCurrent = (worldId: string, requestEpoch: number) => detailEpochs.get(worldId) === requestEpoch;
  const api = vi.fn(async () => ({}));
  const loadCampaigns = vi.fn(async () => undefined);
  const campaignMessage = vi.fn();
  const source = managementAsyncFunctionSource("migrateSelectedCampaign");
  const implementation = Function(
    "elements", "getDashboardWorldDetails", "dashboardWorldDetailRequestEpochs", "isDashboardWorldDetailRequestCurrent",
    "window", "api", "loadCampaigns", "campaignMessage", "initialCampaign",
    `let selectedCampaign = initialCampaign; let campaignSelectionRequest = 1; ${source}\nreturn { migrateSelectedCampaign, selectCampaign(campaign) { selectedCampaign = campaign; campaignSelectionRequest += 1; } };`
  )(
    elements,
    getDashboardWorldDetails,
    detailEpochs,
    isDashboardWorldDetailRequestCurrent,
    { confirm: vi.fn(() => true) },
    api,
    loadCampaigns,
    campaignMessage,
    initialCampaign
  ) as {
    migrateSelectedCampaign(): Promise<void>;
    selectCampaign(campaign: Record<string, unknown>): void;
  };
  return { implementation, elements, detailEpochs, getDashboardWorldDetails, api, loadCampaigns, campaignMessage };
}

function transferVersionsHarness(details: (worldId: string) => Promise<Record<string, unknown>>) {
  const elements = {
    transferTargetWorld: { value: "" },
    transferTargetVersion: {
      disabled: false,
      value: "",
      options: [] as Array<{ label: string; value: string }>,
      replaceChildren(...options: Array<{ label: string; value: string }>) { this.options = options; },
      append(option: { label: string; value: string }) { this.options.push(option); }
    },
    transferPreviewSummary: { className: "status" }
  };
  const detailEpochs = new Map<string, number>();
  const getDashboardWorldDetails = vi.fn((worldId: string) => {
    detailEpochs.set(worldId, (detailEpochs.get(worldId) || 0) + 1);
    return details(worldId);
  });
  const isDashboardWorldDetailRequestCurrent = (worldId: string, requestEpoch: number) => detailEpochs.get(worldId) === requestEpoch;
  const resetTransferPreview = vi.fn((message?: string) => {
    if (message) elements.transferPreviewSummary.className = "status error";
    else elements.transferPreviewSummary.className = "status";
  });
  const source = managementAsyncFunctionSource("loadTransferTargetVersions");
  const implementation = Function(
    "elements", "getDashboardWorldDetails", "dashboardWorldDetailRequestEpochs", "isDashboardWorldDetailRequestCurrent", "resetTransferPreview", "Option",
    `let transferTargetVersionsRequestEpoch = 0; ${source}\nreturn { loadTransferTargetVersions };`
  )(
    elements,
    getDashboardWorldDetails,
    detailEpochs,
    isDashboardWorldDetailRequestCurrent,
    resetTransferPreview,
    class { constructor(public label: string, public value: string) {} }
  ) as { loadTransferTargetVersions(): Promise<void> };
  return { implementation, elements, detailEpochs, getDashboardWorldDetails, resetTransferPreview };
}

describe("campaign migration and transfer detail intent", () => {
  it("enables migration only for a loaded, valid newer world version", () => {
    const versionSelect = {
      disabled: false,
      value: "version-one",
      options: [{ value: "version-one" }, { value: "version-two" }],
      selectedOptions: [{ dataset: { versionNumber: "1" } }]
    };
    const migrateButton = { disabled: false };
    const elements = { campaignWorldVersion: versionSelect, migrateCampaign: migrateButton };
    const updateAvailability = managementFunctionWithBindings<() => void>("updateCampaignMigrationAvailability", {
      elements,
      selectedCampaign: { worldVersionId: "version-one", worldVersionNumber: 1 }
    });

    updateAvailability();
    expect(migrateButton.disabled).toBe(true);
    versionSelect.value = "version-two";
    versionSelect.selectedOptions = [{ dataset: { versionNumber: "2" } }];
    updateAvailability();
    expect(migrateButton.disabled).toBe(false);
    versionSelect.options = [{ value: "version-two" }];
    updateAvailability();
    expect(migrateButton.disabled).toBe(true);
    versionSelect.options = [{ value: "version-one" }, { value: "version-two" }];
    versionSelect.disabled = true;
    updateAvailability();
    expect(migrateButton.disabled).toBe(true);
  });

  const worldA = { id: "world-a", versions: [
    { id: "version-one", versionNumber: 1 },
    { id: "version-two", versionNumber: 2 },
    { id: "version-three", versionNumber: 3 }
  ] };
  const campaignA = { id: "campaign-a", worldId: "world-a", worldVersionId: "version-one", worldVersionNumber: 1 };
  const campaignB = { id: "campaign-b", worldId: "world-a", worldVersionId: "version-one", worldVersionNumber: 1 };

  it("migrates the captured campaign and version when selection stays current", async () => {
    const { implementation, api, loadCampaigns, campaignMessage } = campaignMigrationHarness(campaignA, "version-two", Promise.resolve(worldA));

    await implementation.migrateSelectedCampaign();

    expect(api).toHaveBeenCalledWith("/api/v1/campaigns/campaign-a/migrate-world", expect.objectContaining({
      method: "POST", body: JSON.stringify({ worldVersionId: "version-two", note: "Explicit migration from the World Library interface." })
    }));
    expect(loadCampaigns).toHaveBeenCalledWith("campaign-a", { selectionRequest: 1 });
    expect(campaignMessage).toHaveBeenCalledWith(expect.stringContaining("Campaign migrated to world version 2."), "success");
  });

  it("does not migrate a newly selected campaign while the original world's details are pending", async () => {
    let resolveDetail!: (world: Record<string, unknown>) => void;
    const detail = new Promise<Record<string, unknown>>((resolve) => { resolveDetail = resolve; });
    const { implementation, api, loadCampaigns } = campaignMigrationHarness(campaignA, "version-two", detail);

    const migration = implementation.migrateSelectedCampaign();
    implementation.selectCampaign(campaignB);
    resolveDetail(worldA);
    await migration;

    expect(api).not.toHaveBeenCalled();
    expect(loadCampaigns).not.toHaveBeenCalled();
  });

  it("does not submit a version chosen after migration started", async () => {
    let resolveDetail!: (world: Record<string, unknown>) => void;
    const detail = new Promise<Record<string, unknown>>((resolve) => { resolveDetail = resolve; });
    const { implementation, elements, api } = campaignMigrationHarness(campaignA, "version-two", detail);

    const migration = implementation.migrateSelectedCampaign();
    elements.campaignWorldVersion.value = "version-three";
    resolveDetail(worldA);
    await migration;

    expect(api).not.toHaveBeenCalled();
  });

  it("keeps only the latest target world's versions when detail responses finish out of order", async () => {
    let resolveA!: (world: Record<string, unknown>) => void;
    let resolveB!: (world: Record<string, unknown>) => void;
    const details = (worldId: string) => new Promise<Record<string, unknown>>((resolve) => {
      if (worldId === "world-a") resolveA = resolve;
      else resolveB = resolve;
    });
    const { implementation, elements } = transferVersionsHarness(details);

    elements.transferTargetWorld.value = "world-a";
    const first = implementation.loadTransferTargetVersions();
    elements.transferTargetWorld.value = "world-b";
    const second = implementation.loadTransferTargetVersions();
    resolveB({ versions: [{ id: "version-b", versionNumber: 2 }] });
    await second;
    resolveA({ versions: [{ id: "version-a", versionNumber: 1 }] });
    await first;

    expect(elements.transferTargetVersion.options.map((option) => option.value)).toEqual(["", "version-b"]);
    expect(elements.transferTargetVersion.disabled).toBe(false);
  });

  it("does not present a stale target-world detail failure", async () => {
    let rejectA!: (error: Error) => void;
    let resolveB!: (world: Record<string, unknown>) => void;
    const details = (worldId: string) => worldId === "world-a"
      ? new Promise<Record<string, unknown>>((_resolve, reject) => { rejectA = reject; })
      : new Promise<Record<string, unknown>>((resolve) => { resolveB = resolve; });
    const { implementation, elements, resetTransferPreview } = transferVersionsHarness(details);

    elements.transferTargetWorld.value = "world-a";
    const first = implementation.loadTransferTargetVersions();
    elements.transferTargetWorld.value = "world-b";
    const second = implementation.loadTransferTargetVersions();
    resolveB({ versions: [{ id: "version-b", versionNumber: 2 }] });
    await second;
    const resetCount = resetTransferPreview.mock.calls.length;
    rejectA(new Error("Stale world details failed"));
    await first;

    expect(resetTransferPreview).toHaveBeenCalledTimes(resetCount);
    expect(elements.transferPreviewSummary.className).toBe("status");
    expect(elements.transferTargetVersion.options.map((option) => option.value)).toEqual(["", "version-b"]);
    expect(elements.transferTargetVersion.disabled).toBe(false);
  });
});

describe("transfer target world detail epoch fences", () => {
  it("does not install a target world's detail invalidated while versions are loading", async () => {
    let resolveDetail!: (world: Record<string, unknown>) => void;
    const detail = new Promise<Record<string, unknown>>((resolve) => { resolveDetail = resolve; });
    const { implementation, elements, detailEpochs } = transferVersionsHarness(() => detail);
    elements.transferTargetWorld.value = "world-a";

    const loading = implementation.loadTransferTargetVersions();
    detailEpochs.set("world-a", (detailEpochs.get("world-a") || 0) + 1);
    resolveDetail({ versions: [{ id: "stale-version", versionNumber: 4 }] });
    await loading;

    expect(elements.transferTargetVersion.options.map((option) => option.value)).toEqual([""]);
    expect(elements.transferTargetVersion.disabled).toBe(true);
  });

  it("does not present a failure from target detail invalidated while versions are loading", async () => {
    let rejectDetail!: (error: Error) => void;
    const detail = new Promise<Record<string, unknown>>((_resolve, reject) => { rejectDetail = reject; });
    const { implementation, elements, detailEpochs, resetTransferPreview } = transferVersionsHarness(() => detail);
    elements.transferTargetWorld.value = "world-a";

    const loading = implementation.loadTransferTargetVersions();
    detailEpochs.set("world-a", (detailEpochs.get("world-a") || 0) + 1);
    const resetCount = resetTransferPreview.mock.calls.length;
    rejectDetail(new Error("Stale invalidated detail failure"));
    await loading;

    expect(resetTransferPreview).toHaveBeenCalledTimes(resetCount);
    expect(elements.transferTargetVersion.options.map((option) => option.value)).toEqual([""]);
    expect(elements.transferTargetVersion.disabled).toBe(true);
    expect(elements.transferPreviewSummary.className).toBe("status error");
  });
});

function campaignImportVersionHarness(api: (path: string) => Promise<Record<string, unknown>>) {
  const { document } = parseHTML(managementHtml);
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, any>;
  Object.defineProperty(elements.campaignImportWorld, "value", { value: "world-a", writable: true, configurable: true });
  const worlds = [{ id: "world-a" }];
  const detailCache = new Map<string, Record<string, unknown>>();
  const detailRequests = new Map<string, Promise<Record<string, unknown>>>();
  const detailEpochs = new Map<string, number>();
  const statuses: Array<{ message: string; type: string }> = [];
  const previewCalls = vi.fn(async () => undefined);
  const clearPreview = vi.fn();
  const sourceNames = [
    "getDashboardWorldDetails", "beginDashboardWorldDetailRequest", "isDashboardWorldDetailRequestCurrent",
    "invalidateDashboardWorldDetails", "isCampaignImportRefreshCurrent", "handleCampaignImportRefreshError", "loadCampaignImportVersions"
  ];
  const functions = managementFunctions<Record<string, (...args: never[]) => unknown>>(sourceNames, {
    elements,
    api,
    worlds,
    dashboardWorldDetails: detailCache,
    dashboardWorldDetailRequests: detailRequests,
    dashboardWorldDetailRequestEpochs: detailEpochs,
    campaignArchiveImportActive: () => false,
    refreshCampaignImportPreview: previewCalls,
    clearCampaignArchivePreview: clearPreview,
    setStatus: (message: string, type = "") => statuses.push({ message, type }),
    campaignImportRefreshSequence: 1,
    Option: function Option(label: string, value: string) {
      const option = document.createElement("option");
      option.textContent = label;
      option.value = value;
      return option;
    }
  });
  return {
    elements,
    detailCache,
    detailEpochs,
    statuses,
    previewCalls,
    clearPreview,
    load: functions.loadCampaignImportVersions as (sequence: number) => Promise<void>,
    invalidate: functions.invalidateDashboardWorldDetails as (worldId: string) => void,
    handleError: functions.handleCampaignImportRefreshError as (error: unknown, sequence: number) => void
  };
}

describe("campaign import version detail generations", () => {
  it("does not install or preview a destination invalidated while its detail read is pending", async () => {
    let resolveDetail!: (detail: Record<string, unknown>) => void;
    const pendingDetail = new Promise<Record<string, unknown>>((resolve) => { resolveDetail = resolve; });
    const api = vi.fn()
      .mockImplementationOnce(() => pendingDetail)
      .mockResolvedValueOnce({ id: "world-a", versions: [{ id: "current-version", versionNumber: 2 }] });
    const harness = campaignImportVersionHarness(api);

    const loading = harness.load(1);
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/worlds/world-a"));
    harness.invalidate("world-a");
    resolveDetail({ id: "world-a", versions: [{ id: "retired-version", versionNumber: 1 }] });
    await loading;

    expect([...harness.elements.campaignImportVersion.querySelectorAll("option")].map((option: HTMLOptionElement) => option.value)).toEqual(["", "current-version"]);
    expect(harness.previewCalls).toHaveBeenCalledTimes(1);
  });

  it("does not present a failure from an invalidated destination detail read", async () => {
    let rejectDetail!: (error: Error) => void;
    const pendingDetail = new Promise<Record<string, unknown>>((_resolve, reject) => { rejectDetail = reject; });
    const api = vi.fn()
      .mockImplementationOnce(() => pendingDetail)
      .mockResolvedValueOnce({ id: "world-a", versions: [{ id: "current-version", versionNumber: 2 }] });
    const harness = campaignImportVersionHarness(api);

    const loading = harness.load(1).catch((error) => harness.handleError(error, 1));
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/worlds/world-a"));
    harness.invalidate("world-a");
    rejectDetail(new Error("Retired destination detail failed"));
    await loading;

    expect(harness.statuses).toEqual([]);
    expect([...harness.elements.campaignImportVersion.querySelectorAll("option")].map((option: HTMLOptionElement) => option.value)).toEqual(["", "current-version"]);
    expect(harness.previewCalls).toHaveBeenCalledTimes(1);
    expect(harness.clearPreview).not.toHaveBeenCalled();
  });

  it("keeps a current detail failure visible and lets an explicit retry load fresh versions", async () => {
    const currentWorld = { id: "world-a", versions: [{ id: "current-version", versionNumber: 2 }] };
    const api = vi.fn()
      .mockRejectedValueOnce(new Error("Current destination detail failed"))
      .mockResolvedValueOnce(currentWorld);
    const harness = campaignImportVersionHarness(api);

    await harness.load(1).catch((error) => harness.handleError(error, 1));
    expect(harness.statuses).toHaveLength(1);
    expect(harness.statuses[0]!.message).toContain("Current destination detail failed");
    expect(harness.elements.campaignImportVersion.textContent).toContain("Could not load versions. Select the destination again to retry.");

    await harness.load(1);
    expect(api).toHaveBeenCalledTimes(2);
    expect([...harness.elements.campaignImportVersion.querySelectorAll("option")].map((option: HTMLOptionElement) => option.value)).toEqual(["", "current-version"]);
    expect(harness.previewCalls).toHaveBeenCalledTimes(1);
  });
});
import { renderCharacterEditor } from "../../apps/web/src/character-editor/renderer.js";

it("mounts the character editor into the existing dialog with one alias per line", () => {
  const { document, Event } = parseHTML('<dialog id="characterDialog"></dialog>');
  const host = document.querySelector("#characterDialog")!;
  const generate = vi.fn();
  const change = vi.fn();
  renderCharacterEditor(host, null, { generate, change });
  const aliases = host.querySelector<HTMLTextAreaElement>("#characterAliases")!;
  aliases.value = "Vale, Mira\nThe Fox";
  aliases.dispatchEvent(new Event("input", { bubbles: true }));
  expect(change).toHaveBeenCalledWith("identity.aliases", ["Vale, Mira", "The Fox"]);
  host.querySelector<HTMLButtonElement>("#generateCharacter")!.click();
  expect(generate).toHaveBeenCalledOnce();
  expect(host.querySelector("#characterForm")).not.toBeNull();
  expect(host.querySelector("#characterAliases")?.tagName).toBe("TEXTAREA");
  expect(host.querySelector("#characterMechanics #characterStats")).not.toBeNull();
});

it("preserves comma-containing aliases and untouched profile extensions when reading the editor", () => {
  const character = { name: "Mira", profile: { identity: { aliases: ["Vale, Mira"], custom: "retained" }, story: { role: "Guide" } } };
  const elements = { characterAliases: { value: "Vale, Mira\nThe Fox" }, characterRole: { value: "Guide" } };
  const { profileFromForm } = managementFunctions<{ profileFromForm: () => any }>(["profileFromForm"], {
    characterModalWorkingCharacter: character, characterEditorDraft: createEditorDraft("world-draft", character),
    WORLD_PROFILE_FIELDS: [{ path: "identity.aliases", world: { id: "characterAliases" } }, { path: "story.role", world: { id: "characterRole" } }], elements,
    setEditorDraftField, projectEditorProfile
  });
  expect(profileFromForm()).toMatchObject({ identity: { aliases: ["Vale, Mira", "The Fox"], custom: "retained" }, story: { role: "Guide" } });
});
import { createEditorDraft, setEditorDraftField, projectEditorProfile } from "../../packages/client-core/src/characters/editor-model.js";
import { WORLD_PROFILE_FIELDS } from "../../packages/client-core/src/characters/profile-fields.js";

it("shows the admission message and reference for Generate and Organize", async () => {
  const { document } = parseHTML(managementHtml);
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element])) as Record<string, HTMLInputElement & HTMLDetailsElement>;
  elements.characterGeneratorPrompt!.value = "A traveler";
  Object.defineProperty(elements.worldCharacterEditor, "open", { value: true });
  const error = Object.assign(new Error("Too many requests"), { correlationId: "ref-123" });
  const status = document.createElement("div");
  const common = { editDialogSessions: new Map(), worldSelectionEpoch: 1,
    elements, worldAuthorBusy: false, worldCharacterEditor: worldEditorStub, characterUseFromForm: () => worldEditorStub.fields(), worldAuthorWorkingContent: {}, characterModalBusy: false,
    configuredDefaultTextProvider: () => ({}), window: { confirm: () => true }, WORLD_PROFILE_FIELDS: [],
    profileFromForm: () => ({}), setCharacterModalControls: () => {}, setCharacterStatus: (message: string) => { status.textContent = message; },
    worldContentFromForm: () => ({}), editingCharacterId: "", characterApi: { worlds: {
      generateCharacterPreview: async () => { throw error; }, organizeCharacter: async () => { throw error; }
    } }, selectedWorld: { id: "world", draftRevision: 1 }, selectedCampaign: null,
    characterFromForm: () => ({}), setCharacterProfileOrganizationProgress: () => {},
  };
  const functions = managementFunctions<{ generateCharacterFromPrompt: () => Promise<void>; organizeCharacterProfile: () => Promise<void> }>(["characterAdmissionError", "generateCharacterFromPrompt", "organizeCharacterProfile"], common);
  await functions.generateCharacterFromPrompt();
  expect(status.textContent).toBe("Too many requests Reference: ref-123.");
  await functions.organizeCharacterProfile();
  expect(status.textContent).toBe("Too many requests Reference: ref-123.");
});

it("renders descriptor groups in World order and remounts without duplicate input callbacks", () => {
  const { document, Event } = parseHTML('<dialog id="characterDialog"></dialog>');
  const host = document.querySelector("#characterDialog")!;
  const change = vi.fn();
  renderCharacterEditor(host, null, { change });
  renderCharacterEditor(host, null, { change });
  const role = host.querySelector<HTMLTextAreaElement>("#characterRole")!;
  role.value = "Guide";
  role.dispatchEvent(new Event("input", { bubbles: true }));
  expect(change).toHaveBeenCalledOnce();
  expect([...host.querySelectorAll("#characterAppearance input, #characterAppearance textarea")].map((element) => element.id)).toEqual([
    "characterAncestryOrSpecies", "characterApparentAge", "characterGenderPresentation", "characterBuild", "characterSkinOrComplexion", "characterFace", "characterEyes", "characterHair", "characterDistinguishingFeatures", "characterClothing", "characterEquipmentAndAccessories", "characterOtherVisualDetails"
  ]);
  expect(host.querySelector("#characterAncestryOrSpecies")?.tagName).toBe("INPUT");
});
  it("warns about world roster names and aliases without blocking editing", () => {
    const { document } = parseHTML('<input id="characterName"><p id="characterDuplicateWarning" class="hidden"></p>');
    const elements = Object.fromEntries([...document.querySelectorAll('[id]')].map((element) => [element.id, element])) as Record<string, HTMLElement>;
    const { updateWorldCharacterDuplicateWarning } = managementFunctions<{ updateWorldCharacterDuplicateWarning: () => void }>(["updateWorldCharacterDuplicateWarning"], {
      elements, worldCharacterEditor: worldEditorStub, editingCharacterId: "one", worldAuthorWorkingContent: {},
      playableCharactersFromContent: () => [{ id: "one", name: "Mira" }, { id: "two", name: "Other", profile: { identity: { aliases: ["MIRA"] } } }]
    });
    (elements.characterName as HTMLInputElement).value = " mira ";
    updateWorldCharacterDuplicateWarning();
    expect(elements.characterDuplicateWarning!.classList.contains("hidden")).toBe(false);
    (elements.characterName as HTMLInputElement).value = "Unique";
    updateWorldCharacterDuplicateWarning();
    expect(elements.characterDuplicateWarning!.classList.contains("hidden")).toBe(true);
  });
it("locks an open campaign editor when generation begins or status cannot be read", async () => {
  const locks: boolean[] = [];
  const notices: string[] = [];
  const controller = { setLocked: (locked: boolean) => locks.push(locked) };
  const bindings = {
    characterModalBusy: false, characterApi: { generation: { syncStatus: async () => ({ pendingGeneration: { id: "job" }, generationRecovery: null }) } },
    campaignCharacterController: controller, selectedCampaign: { id: "campaign" }, campaignCharacterLockEpoch: 0, campaignCharacterGenerationLocked: (status: { pendingGeneration: unknown; generationRecovery: unknown }) => Boolean(status.pendingGeneration || status.generationRecovery), elements: { characterDialog: { open: true } }, campaignCharacterLocked: false,
    setCharacterStatus: (message: string) => notices.push(message), setCampaignCharacterReviewLock: () => {}
  };
  const { refreshCampaignCharacterLock } = managementFunctions<{ refreshCampaignCharacterLock: (id: string, controller: object) => Promise<void> }>(["refreshCampaignCharacterLock"], bindings);
  await refreshCampaignCharacterLock("campaign", controller);
  expect(locks).toEqual([true]);
  expect(notices[0]).toMatch(/resolve generation/i);
  bindings.characterApi.generation.syncStatus = async () => { throw new Error("offline"); };
  await refreshCampaignCharacterLock("campaign", controller);
  expect(locks).toEqual([true, true]);
  expect(notices[1]).toMatch(/offline/);
});
it("ignores stale generation responses and unlocks after recovery resolves", async () => {
  const locks: boolean[] = [];
  const pending: Array<(status: object) => void> = [];
  const controller = { setLocked: (locked: boolean) => locks.push(locked) };
  const bindings = {
    characterModalBusy: false, characterApi: { generation: { syncStatus: () => new Promise<object>((resolve) => pending.push(resolve)) } },
    campaignCharacterController: controller, selectedCampaign: { id: "campaign" }, campaignCharacterLockEpoch: 0,
    campaignCharacterGenerationLocked: (status: { pendingGeneration?: unknown; generationRecovery?: { status: string } }) => Boolean(status.pendingGeneration || status.generationRecovery?.status === "recoverable"),
    elements: { characterDialog: { open: true } }, campaignCharacterLocked: true, setCharacterStatus: () => {}, setCampaignCharacterReviewLock: () => {}
  };
  const { refreshCampaignCharacterLock } = managementFunctions<{ refreshCampaignCharacterLock: (id: string, controller: object) => Promise<void> }>(["refreshCampaignCharacterLock"], bindings);
  const first = refreshCampaignCharacterLock("campaign", controller);
  const second = refreshCampaignCharacterLock("campaign", controller);
  pending[1]!({ pendingGeneration: null, generationRecovery: { status: "failed" } });
  await second;
  pending[0]!({ pendingGeneration: { id: "old" }, generationRecovery: null });
  await first;
  expect(locks).toEqual([false]);
  const staleCampaign = refreshCampaignCharacterLock("campaign", controller);
  bindings.selectedCampaign.id = "other";
  pending[2]!({ pendingGeneration: { id: "job" }, generationRecovery: null });
  await staleCampaign;
  expect(locks).toEqual([false]);
});
it("locks only pending or recoverable generation", () => {
  const { campaignCharacterGenerationLocked } = managementFunctions<{ campaignCharacterGenerationLocked: (status: object) => boolean }>(["campaignCharacterGenerationLocked"], {});
  expect(campaignCharacterGenerationLocked({ pendingGeneration: {}, generationRecovery: null })).toBe(true);
  expect(campaignCharacterGenerationLocked({ pendingGeneration: null, generationRecovery: { status: "recoverable" } })).toBe(true);
  expect(campaignCharacterGenerationLocked({ pendingGeneration: null, generationRecovery: { status: "failed" } })).toBe(false);
  expect(campaignCharacterGenerationLocked({ pendingGeneration: null, generationRecovery: null })).toBe(false);
});
it("keeps organized campaign proposals unavailable while generation is locked or status fails", async () => {
  const apply = { disabled: false, title: "" };
  const controller = { saving: false, draft: { conflict: false }, setLocked: vi.fn() };
  const bindings = {
    characterModalBusy: false, worldCharacterEditor: null, campaignCharacterLocked: false, campaignCharacterLockEpoch: 0,
    campaignCharacterController: controller, selectedCampaign: { id: "campaign" },
    characterApi: { generation: { syncStatus: async () => ({ pendingGeneration: { id: "job" }, generationRecovery: null }) } },
    campaignCharacterGenerationLocked: (status: { pendingGeneration: unknown }) => Boolean(status.pendingGeneration),
    elements: { characterDialog: { open: true }, applyCharacterProfileReview: apply }, setCharacterStatus: vi.fn()
  };
  const { setCampaignCharacterReviewLock, refreshCampaignCharacterLock } = managementFunctions<{
    setCampaignCharacterReviewLock: () => void; refreshCampaignCharacterLock: (id: string, controller: object) => Promise<void>
  }>(["setCampaignCharacterReviewLock", "refreshCampaignCharacterLock"], bindings);
  // The extraction harness binds helper names separately, as production does through module scope.
  Object.assign(bindings, { setCampaignCharacterReviewLock });
  await refreshCampaignCharacterLock("campaign", controller);
  expect(apply.disabled).toBe(true);
  expect(controller.setLocked).toHaveBeenCalledWith(true);
});
it("refreshes campaign lock after organizing and retains an open review through conflict", async () => {
  const controller = { draft: { conflict: true }, setLocked: vi.fn() };
  const refresh = vi.fn(async () => {});
  const controls = vi.fn();
  const review = vi.fn();
  const { organizeCharacterProfile } = managementFunctions<{ organizeCharacterProfile: () => Promise<void> }>(["organizeCharacterProfile"], {
    worldAuthorBusy: false, worldCharacterEditor: null, characterModalBusy: false,
    characterFromForm: () => ({ name: "Mira" }), selectedCampaign: { id: "campaign" }, selectedWorld: null,
    campaignCharacterProfileRevision: 2, campaignCharacterController: controller, campaignCharacterLocked: false,
    elements: { characterDialog: { open: true } }, setCampaignCharacterReviewLock: review,
    setCharacterModalControls: controls, setCharacterProfileOrganizationProgress: vi.fn(), setCharacterStatus: vi.fn(),
    characterApi: { campaigns: { organizeCharacter: async () => ({ candidate: {} }) } }, renderCharacterProfileReview: vi.fn(),
    refreshCampaignCharacterLock: refresh, characterAdmissionError: (error: Error) => error.message
  });
  await organizeCharacterProfile();
  expect(controls).toHaveBeenCalledWith(false, true);
  expect(controls).not.toHaveBeenCalledWith(false, false);
  expect(controller.setLocked).toHaveBeenCalledWith(true);
  expect(review).toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledWith("campaign", controller);
});

it("retains proposed fields instead of applying them under a generation lock or conflict", () => {
  const close = vi.fn(), stage = vi.fn();
  for (const [locked, conflict] of [[true, false], [false, true]]) {
    const { applyCharacterProfileReview } = managementFunctions<{ applyCharacterProfileReview: () => void }>(["applyCharacterProfileReview"], {
      worldAuthorBusy: false, worldCharacterEditor: null, characterModalBusy: false, campaignCharacterLocked: locked,
      campaignCharacterController: { draft: { conflict } }, characterProfileOrganizationResult: { candidate: {} },
      elements: { characterProfileReviewDialog: { close } }, stageEditorOrganize: stage
    });
    applyCharacterProfileReview();
  }
  expect(stage).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
it("rechecks generation before applying a campaign proposal", async () => {
  const controller = { draft: { conflict: false } }, close = vi.fn(), stage = vi.fn(), lockReview = vi.fn();
  const { applyCharacterProfileReview } = managementFunctions<{ applyCharacterProfileReview: () => Promise<void> }>(["applyCharacterProfileReview"], {
    worldAuthorBusy: false, worldCharacterEditor: null, characterModalBusy: false, campaignCharacterLocked: false,
    campaignCharacterController: controller, selectedCampaign: { id: "campaign" }, characterProfileOrganizationResult: { candidate: {} },
    elements: { characterProfileReviewDialog: { open: true, close } }, setCampaignCharacterReviewLock: lockReview,
    refreshCampaignCharacterLock: async () => { controller.draft.conflict = true; }, stageEditorOrganize: stage
  });
  await applyCharacterProfileReview();
  expect(lockReview).toHaveBeenCalledWith(true);
  expect(stage).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
it("does not apply proposals after a stale status check", async () => {
  const controller = { draft: { conflict: false } }, close = vi.fn(), stage = vi.fn();
  const { applyCharacterProfileReview } = managementFunctions<{ applyCharacterProfileReview: () => Promise<void> }>(["applyCharacterProfileReview"], {
    worldAuthorBusy: false, worldCharacterEditor: null, characterModalBusy: false, campaignCharacterLocked: false,
    campaignCharacterController: controller, selectedCampaign: { id: "campaign" }, characterProfileOrganizationResult: { candidate: {} },
    elements: { characterProfileReviewDialog: { open: true, close } }, setCampaignCharacterReviewLock: vi.fn(),
    refreshCampaignCharacterLock: async () => undefined, stageEditorOrganize: stage
  });
  await applyCharacterProfileReview();
  expect(stage).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

for (const outcome of ["success", "failure"] as const) it(`rejects late AI ${outcome} after changing world selection`, async () => {
  const { document } = parseHTML(managementHtml);
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map(element => [element.id, element])) as any;
  Object.defineProperty(elements.worldCharacterEditor, "open", { value: true });
  elements.characterGeneratorPrompt.value = "A traveler";
  elements.characterName.value = "Keep current input";
  const response = deferred<any>(), populate = vi.fn(), status = vi.fn(), controls = vi.fn();
  const start = managementScript.indexOf("async function generateCharacterFromPrompt(");
  const end = managementScript.indexOf("\nfunction renderCharacterProfileReview", start);
  const bindings = { elements, worldAuthorBusy: false, worldCharacterEditor: worldEditorStub, characterUseFromForm: () => worldEditorStub.fields(), worldAuthorWorkingContent: {}, characterModalBusy: false,
    configuredDefaultTextProvider: () => ({}), window: { confirm: () => true }, profileFromForm: () => ({}),
    setCharacterModalControls: controls, setCharacterStatus: status, worldContentFromForm: () => ({}), editingCharacterId: "",
    editDialogSessions: new Map(), worldSelectionEpoch: 1,
    characterApi: { worlds: { generateCharacterPreview: () => response.promise } }, populateCharacterForm: populate,
    characterAdmissionError: (error: Error) => error.message, WORLD_PROFILE_FIELDS: [], characterModalWorkingCharacter: { id: "original-id" }
  };
  const harness = Function(...Object.keys(bindings), `${managementScript.slice(start, end)}; return { generateCharacterFromPrompt, changeSelection() { worldSelectionEpoch++; } };`)(...Object.values(bindings));
  const generating = harness.generateCharacterFromPrompt();
  harness.changeSelection();
  if (outcome === "success") response.resolve({ character: { id: "replacement-id", name: "Late generated", profile: {} } });
  else response.reject(new Error("Late failure"));
  await generating;
  expect(populate).not.toHaveBeenCalled();
  expect(status).toHaveBeenCalledTimes(1);
  expect(controls).toHaveBeenCalledTimes(1);
  expect(elements.characterName.value).toBe("Keep current input");
});
