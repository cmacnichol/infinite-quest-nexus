/** What the player can say about a source. Everything but `auto` is a format of another service. */
export type SourceKind = "auto" | "world_json" | "story_text" | "world_text" | "cyoa_json";

export interface ImportSource {
  readonly name: string;
  readonly kind: SourceKind;
  /** The chosen file. Text that was pasted has none. */
  readonly file: File | null;
  readonly text: string;
}

export type RecognizedText =
  | { readonly type: "world"; readonly worldExport: Record<string, unknown> }
  | { readonly type: "story"; readonly story: Record<string, unknown> }
  /** The server tells the formats of the other services apart. */
  | { readonly type: "external"; readonly sourceKind: SourceKind };

/** A campaign backup is a zip file, whatever its name says. Only the server reads what is in it. */
export async function isZip(file: File): Promise<boolean> {
  const [first, second] = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  return first === 0x50 && second === 0x4b;
}

/** JSON, also between the marks that a chat puts around code. */
function parseJson(text: string): Record<string, unknown> | null {
  const plain = text.trim().replace(/^\uFEFF/u, ""), fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(plain)?.[1];
  try {
    const value: unknown = JSON.parse(fenced?.trim() || plain);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

export function recognizeText({ kind, text }: Pick<ImportSource, "kind" | "text">): RecognizedText {
  if (!text.trim()) throw new Error("There is no text in it.");
  if (text.includes("\0")) throw new Error("This file has no text that can be read.");
  if (kind !== "auto") return { type: "external", sourceKind: kind };
  if (/--\s*Turn\s+\d+\s*--/iu.test(text)) return { type: "external", sourceKind: "story_text" };
  const parsed = parseJson(text);
  if (!parsed) {
    if (/^\s*\{\s*"/u.test(text)) throw new Error("This looks like JSON, but it cannot be read. A part may be missing at the end.");
    return { type: "external", sourceKind: "auto" };
  }
  if (parsed.format === "infinite-quest-world") return { type: "world", worldExport: parsed };
  if (parsed.world && Array.isArray(parsed.turns)) return { type: "story", story: parsed };
  if (parsed.info && parsed.chapters && typeof parsed.chapters === "object") return { type: "external", sourceKind: "cyoa_json" };
  if (Array.isArray(parsed.possibleCharacters) || (Array.isArray(parsed.triggerEvents) && ("background" in parsed || "instructions" in parsed))) return { type: "external", sourceKind: "world_json" };
  throw new Error("This is not a world, a campaign or an export that can be imported.");
}
