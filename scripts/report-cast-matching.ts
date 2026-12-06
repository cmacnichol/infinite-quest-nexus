import { readFileSync } from "node:fs";
import type { CastIdentityPolicy } from "../packages/contracts/src/campaign-cast-discovery.js";
import { castMatchingFixtureSchema, castMatchingOutcomes, measureCastMatching } from "./lib/cast-matching-metrics.js";

const { cases } = castMatchingFixtureSchema.parse(JSON.parse(readFileSync(new URL("../tests/fixtures/cast-matching/confident-v3.v1.json", import.meta.url), "utf8")));
const policies = ["strict", "unique_name", "confident_v3"] as const satisfies readonly CastIdentityPolicy[];
const differences = (policy: CastIdentityPolicy) => cases.flatMap(item => Object.entries(castMatchingOutcomes(item, policy))
  .filter(([localKey, outcome]) => outcome !== item.expected[localKey])
  .map(([localKey, outcome]) => ({ wrongAttachment: outcome.startsWith("attach:"),
    line: `- \`${item.id}\`${item.output.length > 1 ? ` (${localKey})` : ""}: wanted \`${item.expected[localKey]}\`, got \`${outcome}\`.${policy === "confident_v3" && item.reason ? ` ${item.reason}` : ""}` })));

const lines = ["| Policy | Turns | Attached | Wrong attachments | Review items | Review items per turn | Filtered | Created |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"];
for (const policy of policies) {
  const metrics = measureCastMatching(cases, policy);
  lines.push(`| \`${policy}\` | ${metrics.turns} | ${metrics.attached} | ${metrics.wrongAttachments} | ${metrics.reviewItems} | ${metrics.reviewItemsPerTurn.toFixed(2)} | ${metrics.filtered} | ${metrics.created} |`);
}
for (const policy of policies) {
  const wrong = differences(policy).filter(item => item.wrongAttachment).map(item => item.line);
  lines.push("", `Wrong attachments under \`${policy}\`:${wrong.length ? "" : " none."}`, ...(wrong.length ? ["", ...wrong] : []));
}
lines.push("", "Other differences from the careful reader under `confident_v3`:", "", ...differences("confident_v3").filter(item => !item.wrongAttachment).map(item => item.line));
process.stdout.write(`${lines.join("\n")}\n`);
