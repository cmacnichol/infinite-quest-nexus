export type AcceptedAdvisory = Readonly<{
  id: string;
  package: string;
  reason: string;
  impact: string;
}>;

/** Throws when the report is not a usable pnpm audit report. */
export function advisoryProblems(report: unknown, accepted: readonly AcceptedAdvisory[]): string[];
