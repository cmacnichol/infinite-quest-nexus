import { campaignEmbeddingConfigResponseSchema, campaignEmbeddingConfigSchema } from "@infinite-quest/contracts";
import { campaignApi } from "../campaign-editor-api.js";
import { block, problemText } from "../ui/blocks.js";
import { createButton, createCheckbox, createField, createSelect, focusWhenReady } from "../ui/controls.js";
import { loadPart } from "../ui/load-part.js";
import { createSettingsForm, moreFields } from "../ui/settings-form.js";
import { IMPLEMENTATIONS, canReindexChronicle, jobProgress, monitorChronicleJob, record, renderChronicleStatus, type JsonRecord } from "./chronicle-status.js";
import { renderRetrievalPreview, renderStoryContextPreview } from "./context-reports.js";
import { createModelField, embeddingProfileModel, embeddingProviderChoices, type ProviderChoice } from "./provider-choices.js";
import { sectionHeading, type CampaignSettingsContext } from "./section.js";

export interface CampaignChroniclePorts {
  providers(): Promise<readonly ProviderChoice[]>;
  models(providerId: string): Promise<Readonly<{ models: readonly Readonly<{ id: string; displayName: string }>[] }>>;
  /** Between two looks at a running job. */
  wait(signal: AbortSignal): Promise<void>;
}

const JOB_STATES: Readonly<Record<string, string>> = { queued: "waiting", running: "running", completed: "finished", failed: "failed" };

async function chronicleParts(context: CampaignSettingsContext, ports: CampaignChroniclePorts): Promise<Node> {
  const { document, campaign, signal, message } = context;
  const readMetrics = () => campaignApi.get<JsonRecord>(campaign.id, "/memory/metrics", signal);
  const [firstMetrics, raw, providers] = await Promise.all([readMetrics(), campaignApi.get<JsonRecord>(campaign.id, "/memory/embedding-config", signal), ports.providers()]);
  if (typeof raw.enabled !== "boolean" || typeof raw.retrievalImplementation !== "string") throw new Error("Reload the page to read the saved settings again.");
  let config = campaignEmbeddingConfigResponseSchema.parse(raw), metrics = record(firstMetrics), working = false, saving = false;
  const fragment = document.createDocumentFragment();

  const status = document.createElement("div");
  status.append(renderChronicleStatus(document, metrics));

  const enabled = createCheckbox(document, "Semantic Retrieval", config.enabled, "Finds earlier passages by their meaning, not only by their words. It needs an embedding provider.");
  enabled.dataset.setting = "semantic-retrieval";
  const provider = createSelect(document, "Embedding provider", embeddingProviderChoices(providers, config.providerProfileId), config.providerProfileId ?? "");
  provider.dataset.setting = "embedding-provider";
  // The saved provider can be one that cannot be used any more. The list then shows no choice.
  const providerId = () => provider.value || null;
  const model = createModelField(document, { label: "Embedding model", value: config.model, kind: "embedding", provider: providerId, load: ports.models, live: context.live });
  const notice = document.createElement("div"), noticeText = document.createElement("p");
  notice.className = "embedding-model-notice";
  notice.setAttribute("role", "status");
  const takeModel = createButton(document, "Use this model", { onClick: () => {
    model.field.value = embeddingProfileModel(providers, provider.value ?? "");
    model.field.focus();
    model.field.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
  } });
  const showNotice = () => {
    const offered = embeddingProfileModel(providers, provider.value ?? "");
    if (!offered || offered === model.field.value.trim()) { notice.replaceChildren(); return; }
    const text = `This provider's model is ${offered}. This campaign has a different one.`;
    // Typing another model leaves the notice as it is, so a screen reader does not repeat it.
    if (notice.hasChildNodes() && noticeText.textContent === text) return;
    noticeText.textContent = text;
    notice.replaceChildren(noticeText, takeModel);
  };
  provider.addEventListener("change", () => { model.providerChanged(); model.field.value = embeddingProfileModel(providers, provider.value ?? ""); showNotice(); });
  model.field.addEventListener("input", showNotice);
  model.element.append(notice);
  showNotice();
  const warning = document.createElement("p");
  warning.className = "settings-form-wide";
  const showWarning = () => {
    const usable = providers.some((item) => item.id === config.providerProfileId && item.providerRole === "embedding" && item.enabled === true);
    warning.textContent = config.enabled && (!usable || !config.model || config.model.startsWith("@preset/"))
      ? "The Chronicle is searched by words only for now. Choose an embedding provider and its model, then save to start indexing." : "";
    warning.hidden = !warning.textContent;
  };
  showWarning();
  const implementation = createSelect(document, "Production implementation", Object.entries(IMPLEMENTATIONS).map(([value, label]) => ({ value, label })), config.retrievalImplementation);
  const shadow = createCheckbox(document, "Compare both implementations", config.retrievalShadowEnabled, "Records diagnostics only. The story always uses the one above.");
  const batch = createField(document, "Batch size", { type: "number", min: 1, max: 128, required: true, value: String(config.batchSize) });
  const documentPrefix = createField(document, "Document prefix", { value: config.documentPrefix ?? "", maxLength: 200 });
  const queryPrefix = createField(document, "Query prefix", { value: config.queryPrefix ?? "", maxLength: 200 });

  const form = createSettingsForm(document, {
    title: "Semantic Retrieval",
    submit: "Save and index",
    content: [warning, enabled, provider, model.element, moreFields(document, "Indexing details", implementation, shadow, batch, documentPrefix, queryPrefix)],
    read: () => ({
      enabled: enabled.checked, providerProfileId: provider.value ?? "", model: model.field.value.trim(), batchSize: batch.value,
      documentPrefix: documentPrefix.value, queryPrefix: queryPrefix.value, retrievalImplementation: implementation.value ?? "", retrievalShadowEnabled: shadow.checked
    }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      if (values.enabled && !values.providerProfileId) throw new Error("Choose an embedding provider.");
      if (values.enabled && !values.model) throw new Error("Choose an embedding model.");
      const result = campaignEmbeddingConfigSchema.safeParse({ ...values, providerProfileId: values.providerProfileId || null, documentPrefix: values.documentPrefix || null, queryPrefix: values.queryPrefix || null });
      if (!result.success) throw new Error(result.error.issues[0]!.message);
      saving = true;
      enable();
      const { jobId } = await campaignApi.saveSettings<{ jobId: string | null }>(campaign.id, "chronicle", result.data, signal).finally(() => { saving = false; enable(); });
      config = campaignEmbeddingConfigResponseSchema.parse(result.data);
      showWarning();
      if (jobId) void work("Indexing", async () => jobId);
      else void readMetrics().then((next) => { if (context.live()) show(next); }, () => undefined);
      return jobId ? "Semantic Retrieval saved. Indexing started." : "Semantic Retrieval saved.";
    }
  });

  const rebuild = createButton(document, "Rebuild memory", { onClick: () => { void work("The rebuild", async () => (await campaignApi.post<{ jobId?: unknown }>(campaign.id, "/memory/reindex")).jobId, rebuild); } });
  const reindex = createButton(document, "Index again", { onClick: () => { void work("Indexing", async () => (await campaignApi.post<{ jobId?: unknown }>(campaign.id, "/memory/embeddings/reindex")).jobId, reindex); } });
  const enable = () => {
    // Saving can start a job of its own.
    rebuild.disabled = working || saving;
    reindex.disabled = working || saving || !canReindexChronicle(config, record(metrics.semanticHealth));
    form.hold(working);
  };
  /** `job` is newer than what the figures say about it. */
  const show = (next: unknown, job?: JsonRecord) => {
    const health = record(record(next).semanticHealth), active = job?.status === "queued" || job?.status === "running";
    metrics = { ...record(next), semanticHealth: job ? { ...health, ...(active ? { status: "indexing", message: "The memories are being indexed." } : {}), jobStatus: job.status, progress: job.progress } : health };
    status.replaceChildren(renderChronicleStatus(document, metrics));
    enable();
  };
  /** Starts a job and follows it. Only one at a time. */
  async function work(name: string, start: () => Promise<unknown>, button?: HTMLElement): Promise<void> {
    if (working) return;
    working = true;
    enable();
    try {
      const done = await monitorChronicleJob(await start(), {
        loadJob: (id) => campaignApi.general(`/api/v1/jobs/${encodeURIComponent(id)}`, signal),
        async onProgress(job) {
          const progress = jobProgress(job.progress);
          message(`${name} is ${JOB_STATES[String(job.status)] ?? "being checked"}${progress?.total ? ` · ${progress.done} of ${progress.total} memories` : ""}.`);
          show(await readMetrics(), job);
        },
        wait: () => ports.wait(signal)
      });
      if (done.status === "failed") message(`${name} failed. The Chronicle itself is unchanged and the story can go on.`, true);
    } catch (error) { if (context.live()) message(problemText(error), true); }
    working = false;
    if (!context.live()) return;
    enable();
    if (button) await focusWhenReady(button);
  }
  enable();
  fragment.append(status, form.element, block(document, "Repair the memory", "Rebuilding makes the memories again from the accepted turns. Indexing again only makes them searchable by meaning. Neither changes the story.", rebuild, reindex));
  return fragment;
}

/** What the next turn would be written with. */
function contextPreview(context: CampaignSettingsContext): HTMLElement {
  const { document, campaign } = context, form = document.createElement("form"), heading = document.createElement("h3"), copy = document.createElement("p"), fields = document.createElement("div"), actions = document.createElement("div");
  form.className = "settings-form";
  heading.textContent = "Story context";
  copy.textContent = "Shows what the next turn would be written with, using the saved settings. It writes nothing, but a search by meaning may ask your embedding provider.";
  fields.className = "settings-form-fields";
  actions.className = "settings-form-actions";
  const direction = createField(document, "Next direction", { maxLength: 4000, placeholder: "What you would write next" });
  direction.classList.add("settings-form-wide");
  const budget = createField(document, "Context budget", { type: "number", min: 512, max: 4_000_000, required: true, value: String(campaign.storyContextBudgetTokens) });
  const turn = createField(document, "Compare with turn", { type: "number", min: 1, placeholder: "The latest one" });
  const compression = createSelect(document, "Compression", [["auto", "Automatic"], ["full", "Full text"], ["balanced", "Balanced"], ["compact", "Compact"], ["summary", "Summary"]].map(([value, label]) => ({ value: value!, label: label! })), "auto", "Only for a search of the Chronicle.");
  const status = document.createElement("p"), report = document.createElement("div");
  status.setAttribute("role", "status");
  report.className = "campaign-report";
  let request = 0;
  const run = async (load: () => Promise<unknown>, draw: (value: unknown) => Node) => {
    if (form.reportValidity?.() === false) return;
    const current = ++request, live = () => context.live() && request === current;
    estimate.disabled = search.disabled = true;
    status.textContent = "Working…";
    try {
      const content = draw(await load());
      if (!live()) return;
      report.replaceChildren(content);
      status.textContent = "The preview is ready.";
    } catch (error) { if (live()) { report.replaceChildren(); status.textContent = problemText(error); } }
    finally { if (live()) estimate.disabled = search.disabled = false; }
  };
  const estimate = createButton(document, "Preview Story context", { kind: "primary", submit: true });
  const search = createButton(document, "Search the Chronicle only", { onClick: () => {
    void run(() => campaignApi.get(campaign.id, `/memory/context-preview?${new URLSearchParams({ budgetTokens: budget.value, compression: compression.value ?? "auto", query: direction.value, recentTurns: "8" })}`, context.signal),
      (value) => renderRetrievalPreview(document, value));
  } });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void run(() => campaignApi.post(campaign.id, "/memory/story-context-preview", { budgetTokens: Number(budget.value), query: direction.value, ...(turn.value ? { turnNumber: Number(turn.value) } : {}) }),
      (value) => renderStoryContextPreview(document, value));
  });
  fields.append(direction, budget, turn, compression);
  actions.append(estimate, search, status);
  form.append(heading, copy, fields, actions, report);
  return form;
}

export function renderCampaignChronicle(context: CampaignSettingsContext, ports: CampaignChroniclePorts): DocumentFragment {
  const { document } = context, fragment = document.createDocumentFragment();
  fragment.append(
    sectionHeading(document, "Chronicle", "What the story remembers, how it is searched, and what reaches the next turn."),
    loadPart(document, { name: "the Chronicle", live: context.live, load: () => chronicleParts(context, ports) }),
    contextPreview(context)
  );
  return fragment;
}
