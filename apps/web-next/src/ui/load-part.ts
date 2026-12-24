import { problemText } from "./blocks.js";
import { createButton } from "./controls.js";
import "./load-part.css";

/**
 * A part of a page that is loaded on its own. When that fails, the rest of the page stays and only this part is tried again.
 * A link can point at it with `id`.
 */
export function loadPart(document: Document, options: Readonly<{
  id?: string;
  /** What is being loaded, as in "Loading the recent campaigns…". */
  name: string;
  load(): Promise<Node>;
  /** False once the page shows something else. */
  live(): boolean;
}>): HTMLElement {
  const part = document.createElement("div");
  part.className = "page-part";
  if (options.id) part.id = options.id;
  const say = (text: string, ...more: Node[]) => {
    const line = document.createElement("p");
    line.setAttribute("role", "status");
    line.textContent = text;
    part.replaceChildren(line, ...more);
  };
  const load = async () => {
    part.setAttribute("aria-busy", "true");
    say(`Loading ${options.name}…`);
    try {
      const content = await options.load();
      if (!options.live()) return;
      part.replaceChildren(content);
      if (options.id && document.defaultView?.location.hash === `#${options.id}`) part.scrollIntoView?.();
    } catch (error) {
      if (!options.live()) return;
      say(`Could not load ${options.name}. ${problemText(error)}`, createButton(document, "Try again", { onClick: () => {
        // The button goes away. Without this the next Tab would start at the top of the page.
        part.tabIndex = -1;
        part.focus();
        void load();
      } }));
    }
    part.setAttribute("aria-busy", "false");
  };
  void load();
  return part;
}
