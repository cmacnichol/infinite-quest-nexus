import type { CharacterCompleteness, InfiniteWorldsSourceReport } from "@infinite-quest/contracts";

type PreviewCharacter = Readonly<{ name: string; completeness?: CharacterCompleteness }>;
export type InfiniteWorldsPreview = Readonly<{
  duplicate: boolean;
  characters?: readonly PreviewCharacter[];
  counts: Readonly<{ entities: number; triggers: number }>;
  warnings?: readonly string[];
  source?: InfiniteWorldsSourceReport;
}>;

const MAX_LISTED_CHARACTERS = 10;
type Level = CharacterCompleteness["level"];

function rating({ level, missing }: CharacterCompleteness): string {
  return level === "complete" ? "complete" : level === "name_only" ? "only a name" : `needs expansion (${missing.join(", ")})`;
}

/** Shows what an Infinite Worlds file will become. Names come from the file, so everything is set as text. */
export function renderInfiniteWorldsPreview(host: HTMLElement, preview: InfiniteWorldsPreview): void {
  const document = host.ownerDocument;
  const line = (text: string) => { const node = document.createElement("p"); node.textContent = text; return node; };
  const list = (entries: readonly string[]) => {
    const node = document.createElement("ul");
    node.append(...entries.map((entry) => { const item = document.createElement("li"); item.textContent = entry; return item; }));
    return node;
  };
  const characters = preview.characters ?? [];
  const lines: HTMLElement[] = [
    line(`${preview.duplicate ? "Duplicate" : "New"} Infinite Worlds world · world details only · no story turns · all ${characters.length} playable character${characters.length === 1 ? "" : "s"} retained · ${preview.counts.entities} entities · ${preview.counts.triggers} triggers`)
  ];
  const rated = characters.flatMap(({ name, completeness }) => completeness ? [{ name, completeness }] : []);
  const names = rated.map(({ name, completeness }) => `${name}: ${rating(completeness)}`);
  if (names.length > MAX_LISTED_CHARACTERS) {
    const count = (level: Level) => rated.filter(({ completeness }) => completeness.level === level).length;
    lines.push(line(`Characters: ${count("complete")} complete · ${count("needs_expansion")} need expansion · ${count("name_only")} only a name`));
    const all = document.createElement("details"), summary = document.createElement("summary");
    summary.textContent = "Show every character";
    all.append(summary, list(names));
    lines.push(all);
  } else if (names.length) lines.push(list(names));
  if (preview.source) {
    const { original, kept, unknown } = preview.source, lost = original === "none";
    if (kept.length) lines.push(line(`${lost ? "Not kept" : "Kept with the world, not used by stories"}: ${kept.join(", ")}`));
    if (unknown.length) lines.push(line(`${lost ? "Not recognised and not kept" : "Not recognised, kept with the world"}: ${unknown.join(", ")}`));
  }
  if (preview.warnings?.length) lines.push(list(preview.warnings));
  host.replaceChildren(...lines);
}

/** The sentence after an import that says how much work is left. Empty when every character is complete. */
export function charactersToExpand(preview: Pick<InfiniteWorldsPreview, "characters">): string {
  const count = (preview.characters ?? []).filter(({ completeness }) => completeness && completeness.level !== "complete").length;
  return count ? ` ${count} character${count === 1 ? " needs" : "s need"} expansion. Each one is marked under Characters in the world editor.` : "";
}
