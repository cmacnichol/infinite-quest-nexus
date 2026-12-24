import { make } from "./dom.js";

export const narrationLines = (narration: string): readonly string[] =>
  narration.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);

/**
 * Draws the narration as the paragraphs of `container` and changes only what differs. Text that grows is added
 * to the end of its paragraph, so what is already on the page keeps its place and its selection.
 */
export function drawNarration(container: HTMLElement, narration: string): void {
  const document = container.ownerDocument;
  const lines = narrationLines(narration);
  for (const [index, line] of lines.entries()) {
    const paragraph = container.children[index] as HTMLElement | undefined;
    if (!paragraph) {
      const added = make(document, "p", "story-narration", line);
      added.dataset.effectiveNarration = "";
      container.append(added);
      continue;
    }
    const shown = paragraph.textContent ?? "";
    if (shown === line) continue;
    const text = paragraph.firstChild as Text | null;
    if (text && shown && line.startsWith(shown)) text.appendData(line.slice(shown.length));
    else paragraph.textContent = line;
  }
  while (container.children.length > lines.length) container.lastElementChild!.remove();
}
