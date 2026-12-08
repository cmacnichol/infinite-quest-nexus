import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";

/** Lists browser tests that passed only after a retry, so intermittent failures stay visible in a green run. */
export default class RetriedTestsReporter implements Reporter {
  private root = "";
  private suite: Suite | null = null;

  onBegin(config: FullConfig, suite: Suite): void {
    this.root = config.rootDir;
    this.suite = suite;
  }

  onEnd(): void {
    const summaryFile = process.env.GITHUB_STEP_SUMMARY;
    const retried = (this.suite?.allTests() ?? []).filter((test) => test.outcome() === "flaky");
    if (!summaryFile || retried.length === 0) return;
    const rows = retried.map((test) => {
      const file = relative(this.root, test.location.file).replaceAll("\\", "/");
      const failure = test.results.find((result) => result.status !== "passed");
      // The message's first line can contain color codes and fixture text; the trace artifact has the details.
      const reason = failure?.status === "timedOut" ? "timed out" : "failed";
      return `- \`${file}:${test.location.line}\` ${test.title.replaceAll("`", "'")} (${reason}, then passed)`;
    });
    appendFileSync(summaryFile, `### Browser tests that needed a retry\n\n${rows.join("\n")}\n\n`);
  }

  printsToStdio(): boolean {
    return false;
  }
}
