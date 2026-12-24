import { WORLD_PROFILE_FIELDS } from "@infinite-quest/client-core";

const GROUPS = [["Identity", "identity."], ["Story", "story."], ["Appearance", "appearance."], ["Notes", "unclassifiedNotes"]] as const;

function text(profile: unknown, path: string): string {
  const value = path.split(".").reduce<unknown>((part, key) => typeof part === "object" && part !== null ? (part as Record<string, unknown>)[key] : undefined, profile);
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === "string").join("\n").trim();
  return typeof value === "string" ? value.trim() : "";
}

/** A character's profile to read: each group that says something, folded together with its fields, then the names of the empty ones. */
export function characterProfileSummary(document: Document, profile: unknown): HTMLElement {
  const element = document.createElement("section"), heading = document.createElement("h4");
  element.className = "character-profile-summary";
  element.dataset.profileSummary = "";
  heading.textContent = "Profile";
  element.append(heading);
  const empty: string[] = [];
  for (const [label, prefix] of GROUPS) {
    const fields = WORLD_PROFILE_FIELDS.filter(({ path }) => path.startsWith(prefix));
    const filled = fields.map((field) => [field.label, text(profile, field.path)] as const).filter(([, value]) => value);
    if (!filled.length) { empty.push(label.toLowerCase()); continue; }
    const group = document.createElement("details"), summary = document.createElement("summary"), list = document.createElement("dl");
    group.setAttribute("open", "");
    summary.textContent = fields.length > 1 ? `${label} (${filled.length} of ${fields.length} filled in)` : label;
    for (const [name, value] of filled) {
      const row = document.createElement("div"), term = document.createElement("dt"), description = document.createElement("dd");
      term.textContent = name;
      description.textContent = value;
      row.append(term, description);
      list.append(row);
    }
    group.append(summary, list);
    element.append(group);
  }
  if (empty.length) {
    const note = document.createElement("p");
    note.textContent = empty.length === GROUPS.length ? "Nothing is filled in yet." : `Without ${new Intl.ListFormat("en", { type: "disjunction" }).format(empty)}.`;
    element.append(note);
  }
  return element;
}
