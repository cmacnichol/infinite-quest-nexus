export type JsonRecord = Record<string, unknown>;
export const record = (value: unknown): JsonRecord => value && typeof value === "object" ? value as JsonRecord : {};

const LABELS: Readonly<Record<string, string>> = {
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
const JOB_STATES: Readonly<Record<string, string>> = { queued: "Queued", running: "Running", completed: "Completed", failed: "Failed" };
export const IMPLEMENTATIONS: Readonly<Record<string, string>> = { legacy_hybrid: "Legacy hybrid", chunked_hybrid: "Chunked hybrid" };
const known = (labels: Readonly<Record<string, string>>, value: unknown) => typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : undefined;

/** Numbers of memories that a job has done and has to do, when it reports them. */
export function jobProgress(value: unknown): { done: number; total: number } | null {
  const progress = record(value), done = Number(progress.processedParents ?? progress.embedded), total = Number(progress.totalParents ?? progress.total);
  return Number.isFinite(done) && Number.isFinite(total) && total >= 0 ? { done: Math.max(0, done), total } : null;
}

/** The state of the memory search in words. A value that this page does not know is not shown as it is. */
export function semanticRetrievalHealthView(health: JsonRecord) {
  const label = known(LABELS, health.status), coverage = Number(health.coveragePercent), progress = record(health.progress), memories = jobProgress(progress);
  const embedded = Number(progress.embeddedChunks), skipped = Number(progress.skippedChunks);
  const parts = [
    ...(memories ? [`${memories.done} of ${memories.total} memories`] : []),
    ...(Number.isFinite(embedded) || Number.isFinite(skipped) ? [`${Math.max(0, embedded || 0)} embedded chunks · ${Math.max(0, skipped || 0)} skipped`] : [])
  ];
  const job = known(JOB_STATES, health.jobStatus) ?? "No active job";
  return {
    status: label ? String(health.status) : "",
    label: label ?? "Status unavailable",
    coverageLabel: Number.isFinite(coverage) ? `${Math.min(100, Math.max(0, Math.round(coverage)))}% compatible vector coverage` : "Coverage unavailable",
    productionLabel: known(IMPLEMENTATIONS, health.retrievalImplementation) ?? "Unavailable",
    shadowLabel: typeof health.retrievalShadowEnabled === "boolean" ? health.retrievalShadowEnabled ? "On" : "Off" : "Unavailable",
    fallbackLabel: typeof health.fallbackCode === "string" && /^[a-z0-9][a-z0-9_.:-]{0,199}$/u.test(health.fallbackCode)
      ? health.fallbackCode.replace(/[_:.-]+/gu, " ") : health.fallbackCode ? "Unavailable" : "None",
    jobLabel: [job, ...parts].join(" · ")
  };
}

/** Whether the saved settings are enough to index the memories again. */
export function canReindexChronicle(config: JsonRecord, health: JsonRecord): boolean {
  const model = typeof config.model === "string" ? config.model.trim() : "";
  return config.enabled === true && Boolean(config.providerProfileId) && Boolean(model) && !model.startsWith("@preset/") && health.status !== "provider_unavailable";
}

export function describe(document: Document, className: string, rows: readonly (readonly [string, string])[]): HTMLElement {
  const list = document.createElement("dl");
  list.className = className;
  list.append(...rows.map(([label, value]) => {
    const row = document.createElement("div"), term = document.createElement("dt"), detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = value;
    row.append(term, detail);
    return row;
  }));
  return list;
}

const amount = (value: unknown) => value === null || value === undefined || !Number.isFinite(Number(value)) ? "—" : Number(value).toLocaleString();

/** How much the Chronicle holds and how well it can be searched. */
export function renderChronicleStatus(document: Document, metrics: JsonRecord): HTMLElement {
  const health = record(metrics.semanticHealth), view = semanticRetrievalHealthView(health);
  const element = document.createElement("section"), heading = document.createElement("h3"), message = document.createElement("p");
  element.className = "chronicle-status";
  if (view.status) element.dataset.state = view.status;
  heading.textContent = view.label;
  message.textContent = typeof health.message === "string" && health.message ? health.message : "Semantic Retrieval status is unavailable.";
  const note = document.createElement("p");
  note.textContent = "The Chronicle itself is kept here and works without Semantic Retrieval.";
  element.append(
    describe(document, "campaign-figures", [
      ["Accepted turns", amount(metrics.turns)], ["Tokens of the whole story", amount(metrics.estimatedCompleteHistoryTokens)],
      ["Memories", amount(metrics.memoryCount)], ["Searchable by meaning", amount(health.indexedMemories ?? metrics.embeddedMemories)]
    ]),
    heading, message,
    describe(document, "campaign-facts", [
      ["Coverage", view.coverageLabel], ["Production", view.productionLabel], ["Shadow comparison", view.shadowLabel], ["Index job", view.jobLabel],
      ...(health.providerName ? [["Provider", [health.providerName, health.providerHealth ?? "unknown", health.model].filter(Boolean).join(" · ")] as const] : []),
      ...(health.fallbackCode ? [["Fallback reason", view.fallbackLabel] as const] : [])
    ]),
    note
  );
  return element;
}

export interface ChronicleJobMonitor {
  loadJob(jobId: string): Promise<unknown>;
  onProgress(job: JsonRecord): Promise<void> | void;
  wait(): Promise<void>;
  maximumPolls?: number;
}

/** Follows a job until it is done. */
export async function monitorChronicleJob(jobId: unknown, monitor: ChronicleJobMonitor): Promise<JsonRecord> {
  if (typeof jobId !== "string" || !jobId) throw new Error("The server did not name the job, so its progress cannot be shown.");
  for (let poll = 0; poll < (monitor.maximumPolls ?? 1200); poll += 1) {
    const job = record(await monitor.loadJob(jobId));
    await monitor.onProgress(job);
    if (job.status === "completed" || job.status === "failed") return job;
    await monitor.wait();
  }
  throw new Error("The job is still running. Reload the page to see how far it is.");
}
