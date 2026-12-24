import "./blocks.css";

/** What went wrong, for the player. When a value was refused before it was sent, the message is a list for programs, and the first of its issues says it. */
export function problemText(error: unknown): string {
  const text = !(error instanceof Error) ? "" : error.name === "ZodError" ? (error as Error & { issues?: readonly { message: string }[] }).issues?.[0]?.message : error.message;
  return text || "The request failed. Try again.";
}

/** A titled part of a page with what can be done there. */
export function block(document: Document, title: string, copy: string, ...content: Node[]): HTMLElement {
  const section = document.createElement("section"), heading = document.createElement("h3"), text = document.createElement("p"), actions = document.createElement("div");
  section.className = "action-block";
  heading.textContent = title;
  text.textContent = copy;
  actions.className = "action-block-actions";
  actions.append(...content);
  section.append(heading, text, actions);
  return section;
}

/** A link to a file that the server makes. */
export function downloadLink(document: Document, label: string, href: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.href = href;
  link.setAttribute("download", "");
  link.textContent = label;
  return link;
}
