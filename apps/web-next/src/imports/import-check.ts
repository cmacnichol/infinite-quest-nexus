import type { CampaignArchivePreviewResponse, CharacterCompleteness, InfiniteWorldsSourceReport } from "@infinite-quest/contracts";
import { fetchJson, WorldEditorApiError } from "../world-editor-api.js";
import { mayBeArchive, recognizeText, type ImportSource, type SourceKind } from "./import-source.js";
import { LEGACY_STORY_IMPORTS } from "./legacy-story.js";

export interface ImportChoices {
  /** The world version that a campaign goes into. Empty: the world that comes with it. */
  readonly worldVersionId: string;
  readonly characterId: string;
  readonly providerId: string;
  readonly model: string;
  readonly writeLastChoices: boolean;
  readonly illustrateLastTurn: boolean;
}

export type ImportProgress = Readonly<{ percent: number; message: string }>;
export type ImportOutcome = Readonly<{ message: string; worldId: string; campaignId?: string }>;

/** A source that the server has read without saving anything. */
export interface CheckedImport {
  readonly title: string;
  readonly ready: boolean;
  readonly facts: readonly (readonly [label: string, value: string])[];
  readonly characters: readonly string[];
  readonly notes: readonly string[];
  /** What the player has to choose for this kind of source. */
  readonly asks: Readonly<{ destination?: "optional" | "required"; provider?: boolean; lastTurn?: boolean; character?: Readonly<{ options: readonly Readonly<{ id: string; name: string }>[]; selected: string }> }>;
  run(progress: (value: ImportProgress) => void): Promise<ImportOutcome>;
}

type Preview = {
  kind: string; valid: boolean; title?: string; duplicate?: boolean; warnings?: string[]; diagnostics?: string[]; source?: InfiniteWorldsSourceReport;
  characters?: { id?: string; name: string; completeness?: CharacterCompleteness }[]; selectedCharacterId?: string | null;
  counts: { turns?: number; estimatedHistoryTokens?: number; entities?: number; relationships?: number; triggers?: number; topLevelTitle?: string; layer1ChaptersCount?: number; sourceWords?: number };
};
type Result = { kind?: string; worldId: string; campaignId?: string; duplicate: boolean; stats?: { turnCount: number; memoryCount: number; assetCount?: number } };

const IMPORTS = "/api/v1/imports";
const PROGRESS_EVERY_MS = 1000;

async function call<T>(method: "GET" | "POST", url: string, body?: object, signal?: AbortSignal): Promise<T> {
  const form = body instanceof FormData;
  const { value } = await fetchJson(url, { method, signal, headers: { Accept: "application/json", ...(body && !form ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: form ? body : JSON.stringify(body) } : {}) });
  return value as T;
}
const post = <T>(path: string, body: object, signal?: AbortSignal) => call<T>("POST", `${IMPORTS}${path}`, body, signal);

/** The server's name for a problem, wherever the answer has it. */
export function problemCode(error: unknown): string {
  if (!(error instanceof WorldEditorApiError)) return "";
  return error.code || String((error.details as { code?: unknown } | undefined)?.code ?? "");
}

const either = new Intl.ListFormat("en", { type: "disjunction" });
const amount = (value: number | undefined, one: string, many = `${one}s`) => `${(value ?? 0).toLocaleString()} ${value === 1 ? one : many}`;
const history = ({ turns, estimatedHistoryTokens }: Preview["counts"]) => `${amount(turns, "turn")}${estimatedHistoryTokens ? `, about ${estimatedHistoryTokens.toLocaleString()} tokens` : ""}`;
const saved = ({ stats }: Result) => stats ? [amount(stats.turnCount, "turn"), amount(stats.memoryCount, "Chronicle memory", "Chronicle memories"), ...(stats.assetCount === undefined ? [] : [amount(stats.assetCount, "image")])].join(", ") : "";
const campaignDone = (result: Result, more = ""): ImportOutcome => ({
  worldId: result.worldId, campaignId: result.campaignId!, message: `${result.duplicate ? "This campaign was already here, so nothing was added." : `The campaign is imported: ${saved(result)}.`}${more}`
});
const AGAIN = "It was imported before. Importing it again opens the one you have.";

function rating({ name, completeness }: NonNullable<Preview["characters"]>[number]): string {
  if (!completeness || completeness.level === "complete") return name;
  return `${name}: ${completeness.level === "name_only" ? "only a name" : `no ${either.format(completeness.missing)} yet`}`;
}

async function checkArchive({ name, file }: ImportSource, { worldVersionId }: ImportChoices, signal: AbortSignal): Promise<CheckedImport> {
  const destination = worldVersionId ? { kind: "existing_world_version", worldVersionId } : { kind: "embedded" }, body = new FormData();
  body.append("file", file!, name);
  body.append("destination", JSON.stringify(destination));
  const { campaign, world, chronicle, assets, previewToken, warnings, ...preview } = await post<CampaignArchivePreviewResponse>("/campaign-archive/preview", body, signal);
  const goesTo = { create_world: "A new world", reuse_world_version: "The same world, which you already have", attach_existing_world_version: "The world you chose" }[preview.destination.operation];
  return {
    title: campaign.title, ready: true, characters: [], notes: [...warnings, "Provider settings and keys are not part of a backup."], asks: { destination: "optional" },
    facts: [["Contains", "A campaign and its world"], ["World", `${world.title}, version ${world.versionNumber}`], ["Goes into", goesTo], ["Player character", campaign.selectedCharacter?.name ?? "None chosen"],
      ["Story", amount(campaign.acceptedTurnCount, "turn")], ["Chronicle", `${amount(chronicle.memoryCount, "memory", "memories")}, ${amount(chronicle.summaryCount, "summary", "summaries")}`], ["Images", amount(assets.originalCount, "image")]],
    run: async () => campaignDone(await post<Result>("/campaign-archive", { previewToken, destination }))
  };
}

async function checkStory({ name }: ImportSource, story: Record<string, unknown>, { worldVersionId }: ImportChoices, signal: AbortSignal): Promise<CheckedImport> {
  const body = { sourceName: name, story, ...(worldVersionId ? { targetWorldVersionId: worldVersionId, characterStrategy: "preserve_source" } : {}) };
  const { title, valid, duplicate, counts, warnings } = await call<Preview>("POST", `${LEGACY_STORY_IMPORTS}/preview`, body, signal);
  return {
    title: title || "A campaign", ready: valid, characters: [], notes: [...(duplicate ? [AGAIN] : []), ...(warnings ?? [])], asks: { destination: "optional" },
    facts: [["Contains", "A campaign and its world"], ["Goes into", worldVersionId ? "The world you chose" : "The world that comes with it"], ["Story", history(counts)]],
    run: async () => campaignDone(await call<Result>("POST", LEGACY_STORY_IMPORTS, body))
  };
}

async function checkWorld({ name }: ImportSource, worldExport: Record<string, unknown>, signal: AbortSignal): Promise<CheckedImport> {
  const body = { sourceName: name, worldExport }, { title, duplicate, counts, warnings } = await post<Preview>("/world/preview", body, signal);
  return {
    title: title || "A world", ready: true, characters: [], notes: [...(duplicate ? [AGAIN] : []), ...(warnings ?? [])], asks: {},
    facts: [["Contains", "A world, without a campaign"], ["Canon", `${amount(counts.entities, "entity", "entities")}, ${amount(counts.relationships, "relationship")}`], ["Triggers", amount(counts.triggers, "trigger")]],
    async run() {
      const result = await post<Result>("/world", body);
      return { worldId: result.worldId, message: result.duplicate ? "This world was already here, so nothing was added." : "The world is imported. It has one published version and a draft you can edit." };
    }
  };
}

/** Asks for a picture of the newest turn. The import is already done, so a problem here only adds a sentence. */
async function illustrateLastTurn(campaignId: string): Promise<string> {
  try {
    const campaign = `/api/v1/campaigns/${encodeURIComponent(campaignId)}`;
    const { enabled } = await call<{ enabled: boolean }>("GET", `${campaign}/illustration-config`);
    if (!enabled) return " The last turn was not illustrated, because pictures are off for this campaign.";
    const last = (await call<{ turns: { id: string; imagePrompt?: string | null }[] }>("GET", `${campaign}/turns`)).turns.at(-1);
    if (!last?.imagePrompt) return " The last turn was not illustrated, because it does not say what to draw.";
    await call("POST", `/api/v1/turns/${encodeURIComponent(last.id)}/illustrations`, {});
    return " The last turn is being illustrated.";
  } catch (error) { return ` The last turn was not illustrated: ${error instanceof Error ? error.message : "the request failed"}`; }
}

async function checkExternal({ name, text }: ImportSource, sourceKind: SourceKind, choices: ImportChoices, signal: AbortSignal): Promise<CheckedImport> {
  const body = {
    sourceName: name, sourceText: text, sourceKind, selectedCharacterIndex: 0, enrichFinalTurn: choices.writeLastChoices,
    ...(choices.worldVersionId ? { targetWorldVersionId: choices.worldVersionId } : {}), ...(choices.characterId ? { selectedCharacterId: choices.characterId } : {}),
    ...(choices.providerId ? { providerProfileId: choices.providerId, ...(choices.model ? { model: choices.model } : {}) } : {})
  };
  const preview = await post<Preview>("/infinite-worlds/preview", body, signal), { kind, valid, counts, characters = [], source } = preview;
  const send = () => post<Result>("/infinite-worlds", body), notes = [...(preview.duplicate ? [AGAIN] : []), ...(preview.diagnostics ?? []), ...(preview.warnings ?? [])];

  if (kind === "story_text") return {
    title: preview.title || "An Infinite Worlds story", ready: valid, characters: [], notes: choices.worldVersionId ? notes : ["Choose the world this story was played in. If you do not have it yet, import the world first."],
    facts: [["Contains", "A story, without its world"], ["Story", choices.worldVersionId ? history(counts) : "Counted once you choose the world"]],
    asks: { destination: "required", lastTurn: true, provider: choices.writeLastChoices, ...(characters.length > 1 ? { character: { options: characters.map(({ id, name: label }) => ({ id: id!, name: label })), selected: preview.selectedCharacterId ?? "" } } : {}) },
    async run() {
      const result = await send();
      return campaignDone(result, choices.illustrateLastTurn ? await illustrateLastTurn(result.campaignId!) : "");
    }
  };

  if (kind === "world_json") {
    const unfinished = characters.filter(({ completeness }) => completeness && completeness.level !== "complete").length, lost = source?.original === "none";
    return {
      title: preview.title || "An Infinite Worlds world", ready: valid, characters: characters.map(rating), asks: {},
      notes: [...notes, ...(source?.kept.length ? [`${lost ? "Not kept" : "Kept with the world, but not used by stories"}: ${source.kept.join(", ")}.`] : []),
        ...(source?.unknown.length ? [`${lost ? "Not recognized and not kept" : "Not recognized, but kept with the world"}: ${source.unknown.join(", ")}.`] : []), "Import the story text afterwards to get the campaign."],
      facts: [["Contains", "A world, without its story"], ["Player characters", amount(characters.length, "character")], ["Canon", amount(counts.entities, "entity", "entities")], ["Triggers", amount(counts.triggers, "trigger")]],
      async run() {
        const { worldId, duplicate } = await send();
        return { worldId, message: duplicate ? "This world was already here, so nothing was added." : `The world is imported.${unfinished ? ` ${amount(unfinished, "character is", "characters are")} not finished. Each one is marked in the world editor.` : ""}` };
      }
    };
  }

  const cyoa = kind === "cyoa_json";
  return {
    title: cyoa ? counts.topLevelTitle || "A Choose Your Own Adventure story" : "An Infinite Worlds world", ready: valid, characters: [], notes, asks: { provider: true },
    facts: cyoa ? [["Contains", "A Choose Your Own Adventure story"], ["First choices", amount(counts.layer1ChaptersCount, "branch", "branches")], ["Becomes", "A new world with 3 to 4 player characters, written by the text provider"]]
      : [["Contains", "The text of a world"], ["Length", amount(counts.sourceWords, "word")], ["Becomes", "A new world, written by the text provider"]],
    async run(progress) {
      const url = `${IMPORTS}/progress?key=${encodeURIComponent(`${name}:${text.length}`)}`;
      const timer = setInterval(() => { void call<{ progressPercent?: number; message?: string }>("GET", url).then((now) => { if (now.progressPercent) progress({ percent: now.progressPercent, message: now.message ?? "" }); }, () => undefined); }, PROGRESS_EVERY_MS);
      try {
        const { worldId, duplicate } = await send();
        return { worldId, message: duplicate ? "This world was already here, so nothing was added." : "The world is ready. Read it, change what you like and publish it to start a campaign." };
      } finally { clearInterval(timer); }
    }
  };
}

/** Has the server read a source. Nothing is saved until `run`. */
export async function checkImport(source: ImportSource, choices: ImportChoices, signal: AbortSignal): Promise<CheckedImport> {
  if (mayBeArchive(source)) {
    try { return await checkArchive(source, choices, signal); }
    catch (error) {
      if (problemCode(error) !== "archive-format-unrecognized") throw error;
      // Older versions saved a campaign as plain text with the same ending.
      if (!/\.story$/iu.test(source.name)) throw new Error("This .zip file is not a campaign backup.");
    }
  }
  const read = source.file ? { ...source, text: await source.file.text() } : source, found = recognizeText(read);
  if (found.type === "world") return checkWorld(read, found.worldExport, signal);
  if (found.type === "story") return checkStory(read, found.story, choices, signal);
  return checkExternal(read, found.sourceKind, choices, signal);
}
