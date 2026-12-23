import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createDatabasePool, initialOwnerId } from "../../../packages/database/src/index.js";
import { repairStoryTextCharacters } from "../../../packages/database/src/story-text-character-repair.js";

// Operator command. See docs/runbooks/story-text-character-repair.md.
const { values } = parseArgs({ options: { owner: { type: "string" }, campaign: { type: "string" }, apply: { type: "boolean", default: false },
  "turn-stats-on": { type: "boolean", default: false } } });
const owner = values.owner === undefined ? null : z.uuid().parse(values.owner);
const campaignId = values.campaign === undefined ? null : z.uuid().parse(values.campaign);
const databaseUrl = process.env.DATABASE_URL || (process.env.DATABASE_URL_FILE ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim() : "");
if (!databaseUrl) throw new Error("DATABASE_URL or DATABASE_URL_FILE is required.");

const pool = createDatabasePool(databaseUrl, 1);
try {
  const campaigns = await repairStoryTextCharacters(pool, { ownerUserId: owner ?? await initialOwnerId(pool), ...(campaignId ? { campaignId } : {}), apply: values.apply, turnStatsOn: values["turn-stats-on"] });
  process.stdout.write(`${JSON.stringify({ applied: values.apply, campaigns }, null, 2)}\n`);
  if (campaigns.some((campaign) => campaign.outcome === "failed")) process.exitCode = 1;
} finally {
  await pool.end();
}
