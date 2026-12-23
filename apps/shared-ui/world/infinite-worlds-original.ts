import { INFINITE_WORLDS_SOURCE_DOCUMENT_ID, infiniteWorldsUnusedEntries } from "@infinite-quest/contracts";

export type InfiniteWorldsOriginalPart = Readonly<{ label: string; text: string }>;

function plainText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value.join("\n");
  return JSON.stringify(value, null, 2);
}

/** The parts of an imported Infinite Worlds file that stories do not use, design notes first. Null for any other world. */
export function readInfiniteWorldsOriginal(content: unknown): readonly InfiniteWorldsOriginalPart[] | null {
  const document = (content as { sourceMaterial?: { documents?: { id?: unknown; text?: unknown }[] } } | null)?.sourceMaterial?.documents?.[0];
  if (document?.id !== INFINITE_WORLDS_SOURCE_DOCUMENT_ID) return null;
  let source: unknown;
  try { source = JSON.parse(String(document.text)); } catch { return null; }
  if (typeof source !== "object" || source === null || Array.isArray(source)) return null;
  const groups = new Map<string, ReturnType<typeof infiniteWorldsUnusedEntries>>();
  for (const entry of infiniteWorldsUnusedEntries(source as Record<string, unknown>)) {
    if (entry.label === null) continue;
    const label = entry.label ?? entry.field;
    groups.set(label, [...groups.get(label) ?? [], entry]);
  }
  return groups.size ? [...groups].map(([label, entries]) => {
    const severalFields = new Set(entries.map(({ field }) => field)).size > 1;
    const text = entries.map(({ field, owner, value }) => {
      const name = [owner, severalFields ? field.split(".").at(-1) : ""].filter(Boolean).join(" · ");
      return name ? `${name}: ${plainText(value)}` : plainText(value);
    });
    return { label: entries[0]!.label ? label[0]!.toUpperCase() + label.slice(1) : label, text: text.join("\n") };
  }) : null;
}

/** Fills a closed disclosure with the read-only parts, or hides it. The text comes from a file, so it is never markup. */
export function renderInfiniteWorldsOriginal(details: HTMLElement, content: unknown): void {
  const parts = readInfiniteWorldsOriginal(content), document = details.ownerDocument;
  details.hidden = !parts;
  if (!parts) { details.replaceChildren(); return; }
  const summary = document.createElement("summary"), note = document.createElement("p"), body = document.createElement("div");
  summary.textContent = "From the original file";
  note.className = "original-file-note";
  note.textContent = "Kept from the Infinite Worlds import. Stories do not use this text, and changes to the world do not change it.";
  body.className = "original-file-body";
  body.tabIndex = 0;
  body.setAttribute("role", "group");
  body.setAttribute("aria-label", "Text from the original file");
  for (const { label, text } of parts) {
    const heading = document.createElement("h4"), value = document.createElement("p");
    heading.textContent = label; value.textContent = text;
    body.append(heading, value);
  }
  details.replaceChildren(summary, note, body);
}
