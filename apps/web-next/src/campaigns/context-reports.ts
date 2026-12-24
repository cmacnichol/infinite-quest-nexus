import { formatChronicleRetrievalAudit } from "@infinite-quest/client-core";
import { storyContextPreviewSchema, type AuxiliaryTurnCheck, type StoryPlanSummary } from "@infinite-quest/contracts";
import { describe, record } from "./chronicle-status.js";

type Audit = Parameters<typeof formatChronicleRetrievalAudit>[0];

const count = (value: number | null) => value === null ? "Unavailable" : value.toLocaleString();
const words = (key: string) => {
  const text = key.replaceAll("_", " ").replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const line = (document: Document, tag: "h4" | "h5" | "p" | "strong", text: string) => {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
};
export const folded = (document: Document, title: string, ...content: Node[]) => {
  const details = document.createElement("details"), summary = document.createElement("summary");
  summary.textContent = title;
  details.append(summary, ...content);
  return details;
};

/** How the Chronicle was searched for a turn. */
export function chronicleRetrievalAudit(document: Document, audit: unknown): HTMLElement {
  const view = formatChronicleRetrievalAudit((audit ?? null) as Audit);
  const list = describe(document, "turn-chronicle-audit", [["Search", view.searchPath], ["Provider", view.provider], ["Query vector", view.queryVector], ...(view.fallback ? [["Fallback", view.fallback] as const] : [])]);
  list.setAttribute("aria-label", "Chronicle retrieval");
  return list;
}

function turnRanges(turns: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const turn of [...new Set(turns)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && last[1] + 1 === turn) last[1] = turn; else ranges.push([turn, turn]);
  }
  return ranges.map(([first, last]) => first === last ? String(first) : `${first}–${last}`).join(", ") || "None";
}

function renderPlan(document: Document, title: string, plan: StoryPlanSummary): HTMLElement {
  const article = document.createElement("article");
  const of = (used: number | null, limit: number | null) => limit === null ? count(used) : `${count(used)} / ${count(limit)}`;
  article.append(
    line(document, "h4", title),
    describe(document, "campaign-facts", [
      ["Campaign tokens", of(plan.contextTokens, plan.campaignBudget)], ["Writer input", of(plan.writerTokens, plan.writerLimit)],
      ["Reviewer input", plan.reviewerTokens === null && plan.reviewerLimit === null ? "Off or unavailable" : of(plan.reviewerTokens, plan.reviewerLimit)],
      ["Earlier narrations", turnRanges(plan.recentTurns)], ["Chronicle turns", turnRanges(plan.chronicleTurns)],
      ["Ledger turns", turnRanges(plan.ledgerTurns)], ["Fact sources", turnRanges(plan.factTurns)]
    ]),
    folded(document, "Estimated tokens by section", describe(document, "campaign-facts", plan.sections.map((section) => [words(section.name), count(section.tokens)]))),
    folded(document, "Coverage and omissions", describe(document, "campaign-facts", [
      ["Directions in recent turns", count(plan.ledgerCovered)], ["Ledger over budget", count(plan.ledgerBudgetOmitted)],
      ["Unread through turn", plan.unreadThrough ? count(plan.unreadThrough) : plan.gaps === null ? "Unavailable" : "None"],
      ["Missing turns", count(plan.gaps)], ["Filtered directions", count(plan.filtered)], ["Oversized directions", count(plan.oversized)],
      ["Protected facts omitted", count(plan.factsOmitted)], ["Chronicle omitted", count(plan.chronicleOmitted)],
      ["Unexamined candidates", count(plan.unexamined)], ["Verified excerpts", count(plan.excerpts)]
    ]), line(document, "p", plan.reasons.map(words).join(" · ") || "No omission reasons recorded.")),
    plan.retrieval ? chronicleRetrievalAudit(document, plan.retrieval) : line(document, "p", "Retrieval audit unavailable.")
  );
  return article;
}

const COMPARISONS = {
  adjacent_append: "Adjacent Story appends", route_changed: "Provider route changed", model_changed: "Model changed", replacement: "Includes a replacement",
  retry_or_repair: "Includes a retry or repair", worker_recovery: "Includes a recovered worker job", unavailable: "No comparable previous turn"
} as const;

const CHECKS: Record<AuxiliaryTurnCheck["operation"], string> = {
  rpg_assessment: "Action assessment", event_trigger_before: "Events before the story", event_trigger_after: "Events after the story",
  scene_coverage_validation: "Scene in the text", event_coverage_validation: "Events in the text", story_choice_repair: "Choice repair"
};
/** The model whose answer counted, and why it was not the Auxiliary model. */
const checkedBy = ({ model, storyModel, result }: AuxiliaryTurnCheck) => result === "accepted" ? model : `${storyModel} (${{
  not_covered: `${model} found a gap`, too_large: `the request was too large for ${model}`, provider_failed: `${model} did not answer`,
  invalid_output: `${model} gave no usable answer`, unavailable: `${model} was not available`
}[result]})`;

/** What the next turn would be written with, beside what an accepted turn was written with. */
export function renderStoryContextPreview(document: Document, value: unknown): DocumentFragment {
  const { estimate, last, unavailable } = storyContextPreviewSchema.parse(value), fragment = document.createDocumentFragment();
  if (last) {
    const { cache } = last, section = document.createElement("section");
    section.className = "story-cache";
    section.append(
      line(document, "h4", `Turn ${last.turnNumber} · Writer prompt cache`),
      line(document, "strong", cache.reusePercent === null ? "Reuse unavailable" : `${cache.reusePercent}% reused`),
      line(document, "p", `Input ${count(cache.inputTokens)} · Cache reads ${count(cache.cachedInputTokens)} · Cache writes ${count(cache.cacheWriteInputTokens)}`),
      line(document, "p", [COMPARISONS[cache.comparison], ...(cache.elapsedSeconds === null ? [] : [`${cache.elapsedSeconds} seconds between submissions`]),
        ...(cache.firstChange === "identical_prompt" ? ["Identical prompt"] : cache.firstChange ? [`First change in ${words(cache.firstChange).toLowerCase()}`] : [])].join(" · "))
    );
    fragment.append(section);
    if (last.checks.length) {
      const checks = describe(document, "campaign-facts story-checks", last.checks.map((check) => [CHECKS[check.operation], checkedBy(check)]));
      checks.setAttribute("aria-label", "Models of the small checks");
      fragment.append(line(document, "h4", `Turn ${last.turnNumber} · Small checks`), checks);
    }
  } else fragment.append(line(document, "p", "No recorded writer request for this turn."));
  const plans = document.createElement("div");
  plans.className = "story-plan-comparison";
  plans.append(estimate ? renderPlan(document, "Next turn estimate", estimate) : line(document, "p", unavailable ?? "Estimate unavailable."));
  if (last?.plan) plans.append(renderPlan(document, `Turn ${last.turnNumber} · Sent to writer`, last.plan));
  fragment.append(line(document, "p", "Token sizes are estimates. Routing, assessments and new campaign state can change the final selection."), plans);
  return fragment;
}

const REASONS: Readonly<Record<string, string>> = {
  summary_checkpoint: "Story summary", open_threads: "Open threads", canonical_fact: "Canonical fact", recent: "Recent turn", relevant: "Fits the direction", chronological: "Spread over the story"
};

/** Which memories a search brings back, with their text. */
export function renderRetrievalPreview(document: Document, value: unknown): DocumentFragment {
  const result = record(value), budget = record(result.budget), chronicle = record(result.scopes).chronicle, fragment = document.createDocumentFragment();
  const memories = Array.isArray(chronicle) ? chronicle.map(record) : [], number = (item: unknown) => Number.isFinite(Number(item)) && item !== null && item !== undefined ? Number(item) : null;
  fragment.append(
    line(document, "h4", memories.length === 1 ? "1 memory found" : `${memories.length.toLocaleString()} memories found`),
    describe(document, "campaign-facts", [
      ["Tokens used", `${count(number(budget.estimatedSelectedTokens))} / ${count(number(budget.configuredTokens))}`],
      ["Compression", words(String(result.selectedCompression ?? "unavailable"))]
    ]),
    chronicleRetrievalAudit(document, result.chronicleRetrieval)
  );
  const list = document.createElement("ol");
  list.className = "retrieval-memories";
  for (const memory of memories) {
    const item = document.createElement("li"), title = document.createElement("strong"), text = document.createElement("p");
    const turn = number(memory.ordinal), relevance = number(memory.relevance), tokens = number(memory.estimatedTokens);
    title.textContent = [REASONS[String(memory.reason)] ?? "Memory", ...(turn ? [`Turn ${turn}`] : []), ...(relevance ? [`${Math.round(Math.min(1, relevance) * 100)}% match`] : []), ...(tokens === null ? [] : [`${count(tokens)} tokens`])].join(" · ");
    text.textContent = String(memory.content ?? "");
    item.append(title, text);
    list.append(item);
  }
  if (memories.length) fragment.append(list);
  return fragment;
}
