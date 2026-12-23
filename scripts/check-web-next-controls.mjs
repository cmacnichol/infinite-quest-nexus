import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Web-Next builds its controls with `src/ui/controls.ts`. This check counts what is left of the plain ones.
 * A file may not gain any. When a file loses some, lower its count here; at zero, remove its entry.
 */
export const REMAINING_PLAIN_CONTROLS = {
  "campaign-continuity-editor.ts": 4,
  "campaign-editor-model.ts": 5,
  "campaign-editor-page.ts": 26,
  "character-mechanics-table.ts": 6,
  "character-organize-panel.ts": 3,
  "character-proposal-list.ts": 3,
  "character-workspace-page.ts": 32,
  "data-transfer-page.ts": 10,
  "settings/campaign-editor.ts": 4,
  "settings/campaign-fields.ts": 43,
  "settings/page.ts": 6,
  "settings/prompt-editor.html": 11,
  "settings/prompt-editor.js": 2,
  "settings/provider-editor.html": 80,
  "settings/provider-editor.js": 8,
  "source-authoring-panel.ts": 22,
  "story-player-view.ts": 32,
  "world-creation-character-roster.ts": 1,
  "world-creation-page.ts": 43,
  "world-editor-page.ts": 21,
  "world-library-page.ts": 2
};

/** Plain controls that stay: a file can be chosen only with a native field, and the start page must work when Web Awesome does not load. */
export const PERMANENT_PLAIN_CONTROLS = {
  "bootstrap.ts": 1,
  "characters/photo-control.ts": 1
};

const TAGS = "button|input|select|textarea";
const MARKUP = new RegExp(`<(?:${TAGS})(?=[\\s>/])`, "gu");
/** A call such as `createElement("button")` or `node(document, "input", "")`. */
const CALL = new RegExp(`\\b([A-Za-z]\\w*)\\(\\s*(?:\\w+(?:\\.\\w+)*\\s*,\\s*)?["'](?:${TAGS})["']`, "gu");
/** In these calls the word names an event, or finds an element that something else made. */
const NOT_CREATING = new Set(["addEventListener", "removeEventListener", "Event", "InputEvent", "querySelector", "querySelectorAll", "closest", "matches", "required", "requiredElement"]);
/**
 * Nexus has its own controls and is going away, so Web-Next may not use its files, from source or from the server.
 * `shared-ui/profile` holds Nexus controls too. `shared-ui/world` serves both interfaces, and its controls are counted like Web-Next's own.
 */
const NEXUS_FILE = /["'`](?:[./]*\/(?:apps\/)?web\/|[./]+\/shared-ui\/(?!world\/)|\/nexus\/[\w./-]+\.(?:js|css|mjs))/gu;

export function countPlainControls(source) {
  const calls = [...source.matchAll(CALL)].filter(([, name]) => !NOT_CREATING.has(name));
  return [...source.matchAll(MARKUP)].length + calls.length;
}

/** `files` maps a path under `apps/web-next/src`, or one that starts with `shared-ui/`, to its text. */
export function findControlViolations(files, remaining = REMAINING_PLAIN_CONTROLS, permanent = PERMANENT_PLAIN_CONTROLS) {
  const violations = [];
  for (const [file, source] of Object.entries(files)) {
    const count = countPlainControls(source), allowed = (remaining[file] ?? 0) + (permanent[file] ?? 0);
    if (count > allowed) violations.push(`${file}: ${count} plain controls, ${allowed} allowed. Create controls with src/ui/controls.ts.`);
    if (count < allowed) violations.push(`${file}: ${count} plain controls, but ${allowed} are recorded. Lower the count in scripts/check-web-next-controls.mjs.`);
    if (NEXUS_FILE.test(source)) violations.push(`${file}: uses a file of the Nexus interface. Web-Next has its own copy of what it needs.`);
    NEXUS_FILE.lastIndex = 0;
  }
  for (const file of Object.keys({ ...remaining, ...permanent })) if (!(file in files)) violations.push(`${file}: recorded in scripts/check-web-next-controls.mjs, but the file is gone.`);
  return violations;
}

export function readWebNextSource(root = process.cwd()) {
  return Object.fromEntries([["apps/web-next/src", ""], ["apps/shared-ui/world", "shared-ui/world/"]].flatMap(([folder, prefix]) => {
    const directory = path.join(root, folder);
    return readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/")).filter((file) => /\.(?:css|html|js|ts)$/u.test(file)).sort()
      .map((file) => [prefix + file, readFileSync(path.join(directory, file), "utf8")]);
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = readWebNextSource();
  if (process.argv.includes("--counts")) {
    for (const [file, source] of Object.entries(files)) { const count = countPlainControls(source); if (count) process.stdout.write(`  "${file}": ${count},\n`); }
  } else {
    const violations = findControlViolations(files);
    if (violations.length) {
      process.stderr.write(`Web-Next control check failed:\n${violations.map((violation) => `- ${violation}\n`).join("")}`);
      process.exitCode = 1;
    } else process.stdout.write(`Web-Next control check passed: ${Object.values(REMAINING_PLAIN_CONTROLS).reduce((sum, count) => sum + count, 0)} plain controls left to convert.\n`);
  }
}
