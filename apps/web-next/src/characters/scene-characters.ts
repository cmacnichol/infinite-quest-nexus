import type { CastBoundary, SceneSuggestion, SceneSuggestionsResponse } from "@infinite-quest/contracts";
import { BUTTON_SELECTOR, createButton, createField, type ButtonControl } from "../ui/controls.js";

/** **New character for this scene**: asks for suggestions and adds the one the player picks. Nothing is written before that. */
export function renderSceneCharacters(host: HTMLElement, options: {
  suggest(direction: string): Promise<SceneSuggestionsResponse>;
  add(suggestion: SceneSuggestion, fence: { expectedCastRevision: number; expectedBoundary: CastBoundary }): Promise<void>;
  /** Null when a change may be made, else why not. */
  blocked(): Promise<string | null>; explain(error: unknown): string;
}): void {
  const doc = host.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "") => { const node = doc.createElement(tag); node.textContent = text; return node; };
  const direction = createField(doc, "Direction (optional)", { rows: 2, maxLength: 2000 }), ask = createButton(doc, "Suggest characters", { kind: "primary" }), status = el("p"), results = el("div");
  direction.id = "cast-scene-direction";
  status.setAttribute("role", "status"); results.className = "cast-scene-results"; host.classList.add("cast-scene");
  host.append(el("p", "Suggests up to four people who could join the current scene. Makes one provider call, and sometimes one more to repair the answer."), direction, ask, status, results);
  const setBusy = (busy: boolean) => { direction.readonly = busy; for (const button of host.querySelectorAll<ButtonControl>(BUTTON_SELECTOR)) button.disabled = busy; };
  async function run(message: string, work: () => Promise<string>) {
    setBusy(true); status.textContent = message;
    try { status.textContent = await options.blocked() ?? await work(); } catch (error) { status.textContent = options.explain(error); } finally { setBusy(false); }
  }
  ask.addEventListener("click", () => { void run("Reading the scene and the world…", async () => {
    const { suggestions, castRevision, boundary } = await options.suggest(direction.value.trim());
    results.replaceChildren(...suggestions.map((suggestion, index) => {
      const card = el("article"), title = el("h2", suggestion.name), role = el("p", suggestion.role), add = createButton(doc, `Add ${suggestion.name}`);
      title.id = `cast-scene-${index}`; card.setAttribute("aria-labelledby", title.id); role.className = "cast-scene-role";
      add.addEventListener("click", () => { void run(`Adding ${suggestion.name}…`, async () => { await options.add(suggestion, { expectedCastRevision: castRevision, expectedBoundary: boundary }); return ""; }); });
      card.append(title, role, el("p", suggestion.personality), add); return card;
    }));
    ask.textContent = "Suggest again";
    return suggestions.length ? "Choose who to add. Nothing is saved yet." : "No suggestion fitted. Try again, or give a direction.";
  }); });
  direction.focus({ preventScroll: true });
}
