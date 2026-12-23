type CostTotal = Readonly<{
  currency: string; amount: string | number; byCategory?: Readonly<{ story?: string | number; image?: string | number; memory?: string | number }>;
  historicalAndUnattributedOperations?: string | number; otherCampaignOperations?: string | number;
}>;
export type CampaignCostSummary = Readonly<{ hasReportedCosts?: boolean; totals?: readonly CostTotal[] }>;

export function formatCost(value: unknown, currency: string): string {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return "—";
  const options: Intl.NumberFormatOptions = { minimumFractionDigits: 2, maximumFractionDigits: 4 };
  return /^[A-Z]{3}$/u.test(currency)
    ? new Intl.NumberFormat(undefined, { ...options, style: "currency", currency }).format(amount)
    : `${new Intl.NumberFormat(undefined, options).format(amount)} ${currency}`;
}

/** What the providers charged for a campaign, for each currency and kind of work. */
export function renderCampaignCosts(document: Document, summary: CampaignCostSummary): HTMLElement {
  const element = document.createElement("div");
  element.className = "campaign-costs";
  const note = document.createElement("p");
  const totals = summary.hasReportedCosts === false ? [] : summary.totals ?? [];
  note.textContent = totals.length
    ? "Charges that your providers reported for this campaign."
    : "No provider has reported a cost for this campaign. Local providers and providers that report no prices are not counted.";
  element.append(note);
  if (!totals.length) return element;
  const table = document.createElement("table");
  const row = (cells: readonly string[], heading: "col" | "row") => {
    const line = document.createElement("tr");
    line.append(...cells.map((text, index) => {
      const cell = document.createElement(heading === "col" || index === 0 ? "th" : "td");
      if (heading === "col" || index === 0) cell.setAttribute("scope", heading === "col" ? "col" : "row");
      cell.textContent = text;
      return cell;
    }));
    return line;
  };
  const head = document.createElement("thead"), body = document.createElement("tbody");
  head.append(row(["Work", ...totals.map((total) => total.currency)], "col"));
  const line = (label: string, value: (total: CostTotal) => unknown) => row([label, ...totals.map((total) => formatCost(value(total), total.currency))], "row");
  body.append(
    line("Story text", (total) => total.byCategory?.story),
    line("Illustrations", (total) => total.byCategory?.image),
    line("Chronicle search", (total) => total.byCategory?.memory),
    line("Total", (total) => total.amount),
    line("Of the total, not tied to a turn", (total) => total.historicalAndUnattributedOperations ?? total.otherCampaignOperations)
  );
  table.append(head, body);
  element.append(table);
  return element;
}
