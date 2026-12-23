import type { CampaignArchivePreviewResponse, CharacterCompleteness, InfiniteWorldsSourceReport } from "@infinite-quest/contracts";
import { fetchJson, WorldEditorApiError } from "../world-editor-api.js";
import { isZip, recognizeText, type ImportSource, type SourceKind } from "./import-source.js";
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

export interface ImportWatcher {
  readonly signal: AbortSignal;
  progress(percent: number, message: string): void;
  /** The server is busy. The request is sent again after a while. */
  waiting(): void;
}
export type ImportOutcome = Readonly<{ message: string; worldId: string; campaignId?: string }>;

/**
 * A source that was read without saving anything.
 *
 * The server takes only a few import requests a minute, and reading counts. So a source is read again only for another world,
 * and `run` takes the other choices.
 */
export interface CheckedImport {
  readonly title: string;
  /** Whether it can be imported at all. The player may still have to choose something. */
  readonly ready: boolean;
  readonly facts: readonly (readonly [label: string, value: string])[];
  readonly characters: readonly string[];
  readonly notes: readonly string[];
  /** What the player has to choose for this kind of source. */
  readonly asks: Readonly<{ destination?: "optional" | "required"; provider?: boolean; lastTurn?: boolean; character?: Readonly<{ options: readonly Readonly<{ id: string; name: string }>[]; selected: string }> }>;
  run(choices: ImportChoices, watcher: ImportWatcher): Promise<ImportOutcome>;
}

type Preview = {
  kind: string; valid: boolean; title?: string; duplicate?: boolean; warnings?: string[]; diagnostics?: string[]; source?: InfiniteWorldsSourceReport;
  characters?: { id?: string; name: string; completeness?: CharacterCompleteness }[]; selectedCharacterId?: string | null;
  counts: { turns?: number; estimatedHistoryTokens?: number; entities?: number; relationships?: number; triggers?: number; topLevelTitle?: string; layer1ChaptersCount?: number; sourceWords?: number };
};
type Result = { kind?: string; worldId: string; campaignId?: string; duplicate: boolean; stats?: { turnCount: number; memoryCount: number; assetCount?: number } };

const IMPORTS = "/api/v1/imports";
const PROGRESS_EVERY_MS = 1000;
const TRIES = 4, LONGEST_WAIT_SECONDS = 60;

async function call<T>(method: "GET" | "POST", url: string, body?: object, signal?: AbortSignal): Promise<T> {
  const form = body instanceof FormData;
  const { value } = await fetchJson(url, { method, signal, headers: { Accept: "application/json", ...(body && !form ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: form ? body : JSON.stringify(body) } : {}) });
  return value as T;
}

function pause(seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); }, timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, seconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Sends a request, and again when the server refused it for being one too many. A refused request changed nothing. */
async function send<T>(url: string, body: object, { signal, waiting }: ImportWatcher): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try { return await call<T>("POST", url, body, signal); }
    catch (error) {
      if (problemCode(error) !== "request_rate_limited" || tries === TRIES) throw error;
      waiting();
      // The first refusal can come from a request that was just given up. Its place is free again in a moment.
      await pause(tries === 1 ? 2 : Math.min((error as WorldEditorApiError).retryAfterSeconds ?? LONGEST_WAIT_SECONDS, LONGEST_WAIT_SECONDS), signal);
    }
  }
}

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
const NO_BACKUP = "This .zip file is not a campaign backup.";
const AGAIN = "It was imported before. Importing it again opens the one you have.";

function rating({ name, completeness }: NonNullable<Preview["characters"]>[number]): string {
  if (!completeness || completeness.level === "complete") return name;
  return `${name}: ${completeness.level === "name_only" ? "only a name" : `no ${either.format(completeness.missing)} yet`}`;
}

async function checkArchive({ name, file }: ImportSource, { worldVersionId }: ImportChoices, watcher: ImportWatcher): Promise<CheckedImport> {
  const destination = worldVersionId ? { kind: "existing_world_version", worldVersionId } : { kind: "embedded" }, body = new FormData();
  body.append("file", file!, name);
  body.append("destination", JSON.stringify(destination));
  const { campaign, world, chronicle, assets, previewToken, warnings, ...preview } = await send<CampaignArchivePreviewResponse>(`${IMPORTS}/campaign-archive/preview`, body, watcher);
  const goesTo = { create_world: "A new world", reuse_world_version: "The same world, which you already have", attach_existing_world_version: "The world you chose" }[preview.destination.operation];
  return {
    title: campaign.title, ready: true, characters: [], notes: [...warnings, "Provider settings and keys are not part of a backup."], asks: { destination: "optional" },
    facts: [["Contains", "A campaign and its world"], ["World", `${world.title}, version ${world.versionNumber}`], ["Goes into", goesTo], ["Player character", campaign.selectedCharacter?.name ?? "None chosen"],
      ["Story", amount(campaign.acceptedTurnCount, "turn")], ["Chronicle", `${amount(chronicle.memoryCount, "memory", "memories")}, ${amount(chronicle.summaryCount, "summary", "summaries")}`], ["Images", amount(assets.originalCount, "image")]],
    run: async (_choices, now) => campaignDone(await send<Result>(`${IMPORTS}/campaign-archive`, { previewToken, destination }, now))
  };
}

async function checkStory({ name }: ImportSource, story: Record<string, unknown>, { worldVersionId }: ImportChoices, watcher: ImportWatcher): Promise<CheckedImport> {
  const body = { sourceName: name, story, ...(worldVersionId ? { targetWorldVersionId: worldVersionId, characterStrategy: "preserve_source" } : {}) };
  const { title, valid, duplicate, counts, warnings } = await send<Preview>(`${LEGACY_STORY_IMPORTS}/preview`, body, watcher);
  return {
    title: title || "A campaign", ready: valid, characters: [], notes: [...(duplicate ? [AGAIN] : []), ...(warnings ?? [])], asks: { destination: "optional" },
    facts: [["Contains", "A campaign and its world"], ["Goes into", worldVersionId ? "The world you chose" : "The world that comes with it"], ["Story", history(counts)]],
    run: async (_choices, now) => campaignDone(await send<Result>(LEGACY_STORY_IMPORTS, body, now))
  };
}

async function checkWorld({ name }: ImportSource, worldExport: Record<string, unknown>, watcher: ImportWatcher): Promise<CheckedImport> {
  const body = { sourceName: name, worldExport }, { title, duplicate, counts, warnings } = await send<Preview>(`${IMPORTS}/world/preview`, body, watcher);
  return {
    title: title || "A world", ready: true, characters: [], notes: [...(duplicate ? [AGAIN] : []), ...(warnings ?? [])], asks: {},
    facts: [["Contains", "A world, without a campaign"], ["Canon", `${amount(counts.entities, "entity", "entities")}, ${amount(counts.relationships, "relationship")}`], ["Triggers", amount(counts.triggers, "trigger")]],
    async run(_choices, now) {
      const result = await send<Result>(`${IMPORTS}/world`, body, now);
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

async function checkExternal({ name, text }: ImportSource, sourceKind: SourceKind, choices: ImportChoices, watcher: ImportWatcher): Promise<CheckedImport> {
  const source = { sourceName: name, sourceText: text, sourceKind, selectedCharacterIndex: 0 }, target = choices.worldVersionId ? { targetWorldVersionId: choices.worldVersionId } : {};
  const writer = ({ providerId, model }: ImportChoices) => providerId ? { providerProfileId: providerId, ...(model ? { model } : {}) } : {};
  const story = { title: "An Infinite Worlds story", ready: true, characters: [] }, contains = ["Contains", "A story, without its world"] as const;
  if (sourceKind === "story_text" && !choices.worldVersionId) return {
    ...story, facts: [contains, ["Story", amount(text.match(/--\s*Turn\s+\d+\s*--/giu)?.length, "turn")]], notes: ["Choose the world this story was played in. If you do not have it yet, import the world first."],
    asks: { destination: "required", lastTurn: true }, run: () => Promise.reject(new Error("Choose the world this story was played in."))
  };
  const preview = await send<Preview>(`${IMPORTS}/infinite-worlds/preview`, { ...source, ...target, ...writer(choices), enrichFinalTurn: false }, watcher), { kind, valid, counts, characters = [], source: parts } = preview;
  const commit = (more: object, now: ImportWatcher) => send<Result>(`${IMPORTS}/infinite-worlds`, { ...source, ...target, ...more }, now), notes = [...(preview.duplicate ? [AGAIN] : []), ...(preview.diagnostics ?? []), ...(preview.warnings ?? [])];

  if (kind === "story_text") {
    const several = characters.length > 1;
    return {
      ...story, title: preview.title || story.title, ready: valid || several, facts: [contains, ["Goes into", "The world you chose"], ["Story", history(counts)]],
      // Without a character, the only warning is that one has to be chosen.
      notes: valid || !several ? notes : preview.diagnostics ?? [],
      asks: { destination: "required", lastTurn: true, ...(several ? { character: { options: characters.map(({ id, name: label }) => ({ id: id!, name: label })), selected: preview.selectedCharacterId ?? "" } } : {}) },
      async run(now, watch) {
        const result = await commit({ enrichFinalTurn: now.writeLastChoices, ...(now.characterId ? { selectedCharacterId: now.characterId } : {}), ...(now.writeLastChoices ? writer(now) : {}) }, watch);
        return campaignDone(result, now.illustrateLastTurn ? await illustrateLastTurn(result.campaignId!) : "");
      }
    };
  }

  if (kind === "world_json") {
    const unfinished = characters.filter(({ completeness }) => completeness && completeness.level !== "complete").length, lost = parts?.original === "none";
    return {
      title: preview.title || "An Infinite Worlds world", ready: valid, characters: characters.map(rating), asks: {},
      notes: [...notes, ...(parts?.kept.length ? [`${lost ? "Not kept" : "Kept with the world, but not used by stories"}: ${parts.kept.join(", ")}.`] : []),
        ...(parts?.unknown.length ? [`${lost ? "Not recognized and not kept" : "Not recognized, but kept with the world"}: ${parts.unknown.join(", ")}.`] : []), "Import the story text afterwards to get the campaign."],
      facts: [["Contains", "A world, without its story"], ["Player characters", amount(characters.length, "character")], ["Canon", amount(counts.entities, "entity", "entities")], ["Triggers", amount(counts.triggers, "trigger")]],
      async run(_choices, watch) {
        const { worldId, duplicate } = await commit({ enrichFinalTurn: false }, watch);
        return { worldId, message: duplicate ? "This world was already here, so nothing was added." : `The world is imported.${unfinished ? ` ${amount(unfinished, "character is", "characters are")} not finished. Each one is marked in the world editor.` : ""}` };
      }
    };
  }

  const cyoa = kind === "cyoa_json";
  return {
    title: cyoa ? counts.topLevelTitle || "A Choose Your Own Adventure story" : "An Infinite Worlds world", ready: valid, characters: [], notes, asks: { provider: true },
    facts: cyoa ? [["Contains", "A Choose Your Own Adventure story"], ["First choices", amount(counts.layer1ChaptersCount, "branch", "branches")], ["Becomes", "A new world with 3 to 4 player characters, written by the text provider"]]
      : [["Contains", "The text of a world"], ["Length", amount(counts.sourceWords, "word")], ["Becomes", "A new world, written by the text provider"]],
    async run(now, watch) {
      const url = `${IMPORTS}/progress?key=${encodeURIComponent(`${name}:${text.length}`)}`;
      const timer = setInterval(() => { void call<{ progressPercent?: number; message?: string }>("GET", url).then((state) => { if (state.progressPercent) watch.progress(state.progressPercent, state.message ?? ""); }, () => undefined); }, PROGRESS_EVERY_MS);
      try {
        const { worldId, duplicate } = await commit({ enrichFinalTurn: false, ...writer(now) }, watch);
        return { worldId, message: duplicate ? "This world was already here, so nothing was added." : "The world is ready. Read it, change what you like and publish it to start a campaign." };
      } finally { clearInterval(timer); }
    }
  };
}

/** Has the server read a source. Nothing is saved until `run`. */
export async function checkImport(source: ImportSource, choices: ImportChoices, watcher: ImportWatcher): Promise<CheckedImport> {
  if (source.file && await isZip(source.file)) {
    try { return await checkArchive(source, choices, watcher); }
    catch (error) { throw problemCode(error) === "archive-format-unrecognized" ? new Error(NO_BACKUP) : error; }
  }
  if (/\.zip$/iu.test(source.name)) throw new Error(NO_BACKUP);
  const read = source.file ? { ...source, text: await source.file.text() } : source, found = recognizeText(read);
  if (found.type === "world") return checkWorld(read, found.worldExport, watcher);
  if (found.type === "story") return checkStory(read, found.story, choices, watcher);
  return checkExternal(read, found.sourceKind, choices, watcher);
}
