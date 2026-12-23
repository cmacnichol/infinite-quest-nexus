import { campaignApi, type CampaignSummary } from "../campaign-editor-api.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton } from "../ui/controls.js";

export interface CampaignSectionContext {
  readonly document: Document;
  readonly campaign: CampaignSummary;
  message(text: string, error?: boolean): void;
  go(path: string): void;
}

export const problemText = (error: unknown): string => error instanceof Error && error.message ? error.message : "The request failed. Try again.";

export function sectionHeading(document: Document, title: string, copy: string): HTMLElement {
  const header = document.createElement("header"), heading = document.createElement("h2"), text = document.createElement("p");
  header.className = "campaign-section-heading";
  heading.textContent = title;
  text.textContent = copy;
  header.append(heading, text);
  return header;
}

export function block(document: Document, title: string, copy: string, ...content: Node[]): HTMLElement {
  const section = document.createElement("section"), heading = document.createElement("h3"), text = document.createElement("p"), actions = document.createElement("div");
  section.className = "campaign-block";
  heading.textContent = title;
  text.textContent = copy;
  actions.className = "campaign-block-actions";
  actions.append(...content);
  section.append(heading, text, actions);
  return section;
}

function download(document: Document, label: string, href: string): HTMLElement {
  const link = document.createElement("a");
  link.href = href;
  link.textContent = label;
  return link;
}

/** Everything that leaves with, sets aside or ends a campaign. */
export function renderCampaignData(context: CampaignSectionContext): DocumentFragment {
  const { document, campaign, message } = context, base = `/api/v1/campaigns/${encodeURIComponent(campaign.id)}`;
  const fragment = document.createDocumentFragment();
  let archived = campaign.status === "archived";

  const status = createButton(document, "", { onClick: async () => {
    const next = archived ? "active" : "archived";
    if (next === "archived" && !await confirmAction(document, { title: "Archive this campaign?", message: `“${campaign.title}” will be set aside. Its story and settings stay, and you can restore it here.`, confirm: "Archive campaign" }, status)) return;
    status.disabled = true;
    try {
      await campaignApi.patch(campaign.id, "", { status: next });
      archived = next === "archived";
      showStatus();
      message(archived ? "Campaign archived." : "Campaign restored.");
    } catch (error) { message(problemText(error), true); }
    finally { status.disabled = false; }
  } });
  status.dataset.action = "campaign-status";
  const statusBlock = block(document, "", "", status);
  function showStatus(): void {
    status.textContent = archived ? "Restore campaign" : "Archive campaign";
    statusBlock.querySelector("h3")!.textContent = archived ? "Restore" : "Archive";
    statusBlock.querySelector("p")!.textContent = archived ? "This campaign is archived. Restore it to list it as active again." : "Sets the campaign aside without deleting anything.";
  }
  showStatus();

  const remove = createButton(document, "Delete campaign", { kind: "danger", onClick: async () => {
    if (!await confirmAction(document, {
      title: "Delete this campaign?", message: "This cannot be undone.", details: ["The accepted turns, the Chronicle and the campaign's state are deleted.", "Export the Campaign Archive first if you may need it again."],
      confirm: "Delete campaign", kind: "danger", typed: campaign.title
    }, remove)) return;
    remove.disabled = true;
    try { await campaignApi.remove(campaign.id, campaign.title); context.go("/app/campaigns"); }
    catch (error) { remove.disabled = false; message(problemText(error), true); }
  } });
  remove.dataset.action = "delete-campaign";
  const danger = block(document, "Delete", "Deletes this campaign and everything that belongs to it.", remove);
  danger.classList.add("campaign-danger");

  fragment.append(
    sectionHeading(document, "Campaign data", "Take a copy of this campaign, set it aside, or delete it."),
    block(document, "Campaign Archive", "One file with the story, the world version and the original images. You can import it again.", download(document, "Export Campaign Archive", `${base}/export`)),
    block(document, "Readable story", "The accepted story as text, for reading outside Infinite Quest.",
      download(document, "Export as web page", `${base}/readable-export?format=html`), download(document, "Export as Markdown", `${base}/readable-export?format=markdown`)),
    statusBlock, danger
  );
  return fragment;
}
