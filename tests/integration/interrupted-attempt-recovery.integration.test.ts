import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createSettingsActivationGuard } from "../../services/runtime/src/settings-activation.js";
import { settingsDigest } from "../../services/runtime/src/instance-settings.js";
import { settingsFixture } from "../fixtures/instance-settings.js";
import { runtimePolicy } from "../helpers/instance-settings-runtime.js";
import { runDispatchRecovery } from "../helpers/recover-cancelled-dispatches.js";

type Kind = "story" | "cast_discovery" | "authoring" | "illustration";
type Attempt = Readonly<{ id: string; kind: Kind; parent: string }>;

const migrations = resolve("database/migrations");
const HASH = "a".repeat(64);
/** The parent table of each kind, the field that names the job, its final states, and the states in which it can still run. */
const PARENTS = {
  story: { table: "generation_jobs", field: "generationJobId", final: ["completed", "failed", "discarded", "cancelled"],
    open: ["queued", "replacement_queued", "assessing", "generating", "validating", "committing", "recoverable"] },
  cast_discovery: { table: "campaign_cast_discovery_jobs", field: "jobId", final: ["complete", "failed", "cancelled"],
    open: ["queued", "running", "retry_wait"] },
  authoring: { table: "authoring_jobs", field: "jobId", final: ["applied", "expired", "failed", "cancelled"],
    open: ["queued", "running", "awaiting_review", "recoverable", "cancel_requested"] },
  illustration: { table: "illustration_prompt_jobs", field: "promptJobId", final: ["completed", "fallback", "failed", "cancelled"],
    open: ["queued", "refining", "recoverable"] },
} as const satisfies Record<Kind, unknown>;
const KINDS = Object.keys(PARENTS) as Kind[];

describe("recovery of interrupted provider attempts", () => {
  let pool: DatabasePool, owner: string;
  const policy = runtimePolicy(), snapshot = settingsFixture();

  /** Migrates up to and including the given number, as an older release did. */
  async function migrateTo(last: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "iq-interrupted-attempts-"));
    try {
      for (const file of await readdir(migrations)) if (file.slice(0, 4) <= last) await copyFile(join(migrations, file), join(directory, file));
      await migrateDatabase(pool, directory);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /** Only the job row matters here, so foreign keys and triggers are off while it is written. */
  async function writeJob(sql: string, values: unknown[]): Promise<string> {
    return withTransaction(pool, async (client) => {
      await client.query("SET LOCAL session_replication_role='replica'");
      return (await client.query(sql, values)).rows[0].id;
    });
  }

  async function addJob(kind: Kind, status: string): Promise<string> {
    const other = randomUUID();
    if (kind === "story") return writeJob(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$2,$3,2,'Continue',$4) RETURNING id`, [owner, other, randomUUID(), status]);
    if (kind === "cast_discovery") return writeJob(`INSERT INTO campaign_cast_discovery_jobs(owner_user_id,campaign_id,turn_id,turn_number,narration_revision,timeline_revision,
        source_hash,protocol,source,chunks,execution_snapshot,status,lease_token,lease_owner,lease_expires_at)
      VALUES($1,$2,$2,1,0,0,$3,'cast-discovery-v1','{}','[]','{}',$4,CASE WHEN $4='running' THEN gen_random_uuid() END,
        CASE WHEN $4='running' THEN 'stopped' END,CASE WHEN $4='running' THEN clock_timestamp()-interval '1 hour' END) RETURNING id`, [owner, other, HASH, status]);
    if (kind === "authoring") return writeJob(`INSERT INTO authoring_jobs(owner_user_id,kind,target,input,request_hash,idempotency_key,status)
      VALUES($1,'character','{}','{}',$2,$3,$4) RETURNING id`, [owner, HASH, randomUUID(), status]);
    return writeJob("INSERT INTO illustration_prompt_jobs(owner_user_id,campaign_id,segment_id,status) VALUES($1,$2,$2,$3) RETURNING id", [owner, other, status]);
  }

  async function setStatus(attempt: Attempt, status: string): Promise<void> {
    await writeJob(`UPDATE ${PARENTS[attempt.kind].table} SET status=$2 WHERE id=$1 RETURNING id`, [attempt.parent, status]);
  }

  async function addAttempt(kind: Kind, jobStatus: string, status: "reserved" | "dispatched" = "dispatched"): Promise<Attempt> {
    const parent = await addJob(kind, jobStatus);
    const id = (await pool.query(`INSERT INTO prepared_text_physical_attempts(owner_user_id,logical_kind,reservation_key,logical_reservation,plan_hash,
        candidate_ordinal,requested_model,provider_policy,request_payload_hash,request_body,status,dispatched_at)
      VALUES($1,$2,$3,$4,$5,0,'fixture','{}',$5,'{}',$6,CASE WHEN $6='dispatched' THEN clock_timestamp() END) RETURNING id`,
    [owner, kind, randomUUID(), JSON.stringify({ kind, ownerUserId: owner, [PARENTS[kind].field]: parent }), HASH, status])).rows[0].id;
    return { id, kind, parent };
  }

  /** The error of the activation check, or null when it passes. Nothing is activated. */
  async function blocker(): Promise<string | null> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // A receipt counts whatever the time zone of the session is.
      await client.query("SET LOCAL TIME ZONE 'America/New_York'");
      return await createSettingsActivationGuard(policy)(client, { schemaVersion: 1, installationId: policy.installationId, requested: snapshot } as never,
        { maintenanceReference: "test/interrupted", policyDigest: settingsDigest(policy) } as never).then(() => null, (error: Error) => error.message);
    } finally { await client.query("ROLLBACK"); client.release(); }
  }

  async function manifestEntry(attempt: Attempt, parentStatus: string) {
    const fingerprint = await withTransaction(pool, async (client) => {
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      return (await client.query("SELECT md5(to_jsonb(a)::text) AS value FROM prepared_text_physical_attempts a WHERE id=$1", [attempt.id])).rows[0].value;
    });
    return { attempt_id: attempt.id, parent_job: attempt.parent, kind: attempt.kind, parent_status: parentStatus, row_fingerprint: fingerprint };
  }

  const recover = async (attempt: Attempt, parentStatus: string) => runDispatchRecovery([await manifestEntry(attempt, parentStatus)], "test/interrupted");
  const ledger = async () => (await pool.query("SELECT to_jsonb(a)::text AS row FROM prepared_text_physical_attempts a ORDER BY id")).rows;
  const clear = () => pool.query("DELETE FROM prepared_text_physical_attempts");

  /** What the recovery script of the release before 0177 wrote. */
  const oldReceipt = (attempt: Attempt) => withTransaction(pool, async (client) => {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query(`INSERT INTO cancelled_dispatch_recoveries(attempt_id,owner_user_id,parent_job_id,logical_kind,attempt_sha256,maintenance_reference)
      SELECT a.id,a.owner_user_id,$2,a.logical_kind,sha256(convert_to(to_jsonb(a)::text,'UTF8')),'test/older-release'
      FROM prepared_text_physical_attempts a WHERE a.id=$1`, [attempt.id, attempt.parent]);
  });

  const older: Attempt[] = [];

  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!);
    // 0140 and 0165 each added a column to the attempts, so a receipt of each time was made from another set of columns.
    for (const release of ["0139", "0164", "0176"]) {
      await migrateTo(release);
      owner ??= await initialOwnerId(pool);
      const attempt = await addAttempt(release === "0164" ? "cast_discovery" : "story", "cancelled");
      await oldReceipt(attempt);
      older.push(attempt);
    }
    await migrateDatabase(pool, migrations);
  }, 120_000);
  afterEach(async () => { await clear(); });
  afterAll(async () => { await pool?.end(); });

  it("counts the receipts of older releases again, as long as the attempt and its job are unchanged", async () => {
    expect(await blocker()).toBeNull();
    for (const attempt of older) {
      await pool.query("UPDATE prepared_text_physical_attempts SET request_body='changed' WHERE id=$1", [attempt.id]);
      expect(await blocker()).toBe("settings_active_invocations");
      await pool.query("UPDATE prepared_text_physical_attempts SET request_body='{}' WHERE id=$1", [attempt.id]);
      await setStatus(attempt, "failed");
      expect(await blocker()).toBe("settings_active_invocations");
      await setStatus(attempt, "cancelled");
    }
    expect(await blocker()).toBeNull();
  });

  it("keeps a receipt when a later migration adds columns, and still notices a changed attempt", async () => {
    const attempt = await addAttempt("story", "cancelled");
    await recover(attempt, "cancelled");
    expect(await blocker()).toBeNull();
    await pool.query("ALTER TABLE prepared_text_physical_attempts ADD COLUMN later_evidence text, ADD COLUMN later_count integer NOT NULL DEFAULT 0");
    try {
      expect(await blocker()).toBeNull();
      await pool.query("UPDATE prepared_text_physical_attempts SET provider_response_id='late-answer'");
      expect(await blocker()).toBe("settings_active_invocations");
      await pool.query("UPDATE prepared_text_physical_attempts SET provider_response_id=NULL");
      expect(await blocker()).toBeNull();
      // A new receipt covers the new columns too.
      const next = await addAttempt("story", "cancelled");
      await recover(next, "cancelled");
      expect(await blocker()).toBeNull();
      await pool.query("UPDATE prepared_text_physical_attempts SET later_count=1 WHERE id=$1", [next.id]);
      expect(await blocker()).toBe("settings_active_invocations");
    } finally {
      await clear();
      await pool.query("ALTER TABLE prepared_text_physical_attempts DROP COLUMN later_evidence, DROP COLUMN later_count");
    }
  });

  it("clears reviewed attempts of every kind of job in every final state and leaves the ledger as it is", async () => {
    const entries = [];
    for (const kind of KINDS) for (const status of PARENTS[kind].final) for (const state of ["dispatched", "reserved"] as const) {
      entries.push(await manifestEntry(await addAttempt(kind, status, state), status));
    }
    const before = await ledger();
    expect(await blocker()).toBe("settings_active_invocations");
    runDispatchRecovery(entries.slice(1), "test/interrupted");
    // One attempt that nobody reviewed is enough to block.
    expect(await blocker()).toBe("settings_active_invocations");
    runDispatchRecovery(entries.slice(0, 1), "test/interrupted");
    expect(await blocker()).toBeNull();
    expect(await ledger()).toEqual(before);
  });

  it("blocks and refuses attempts of a job that can still run and of a direct request", async () => {
    for (const kind of KINDS) for (const status of PARENTS[kind].open) {
      const attempt = await addAttempt(kind, status);
      expect(await blocker(), `${kind} ${status}`).toBe("settings_active_invocations");
      const recorded = (await pool.query("SELECT recoverable FROM unresolved_text_attempts WHERE attempt_id=$1", [attempt.id])).rows;
      expect(recorded, `${kind} ${status}`).toEqual([{ recoverable: false }]);
      await clear();
    }
    const running = await addAttempt("cast_discovery", "queued");
    await expect(recover(running, "queued")).rejects.toThrow("Dispatch recovery failed");
    // The reviewer saw another state than the job has now.
    await expect(recover(running, "complete")).rejects.toThrow("Dispatch recovery failed");
    await clear();
    // The job belongs to somebody else, so nothing is known about this attempt.
    const foreign = await addAttempt("story", "completed");
    await writeJob("UPDATE generation_jobs SET owner_user_id=$2 WHERE id=$1 RETURNING id", [foreign.parent, randomUUID()]);
    await expect(recover(foreign, "completed")).rejects.toThrow("Manifest does not match");
    await expect(recover(foreign, "deleted")).rejects.toThrow("Manifest does not match");
    await clear();
    await pool.query(`INSERT INTO prepared_text_physical_attempts(owner_user_id,logical_kind,reservation_key,logical_reservation,plan_hash,candidate_ordinal,
      requested_model,provider_policy,request_payload_hash,request_body) VALUES($1,'direct',$2,'{}',$3,0,'fixture','{}',$3,'{}')`, [owner, randomUUID(), HASH]);
    expect(await blocker()).toBe("settings_active_invocations");
  });

  it("drops a receipt when its job runs again, and accepts a new review after that", async () => {
    const attempt = await addAttempt("cast_discovery", "failed");
    await recover(attempt, "failed");
    expect(await blocker()).toBeNull();
    // Retry puts the same job back into the queue.
    await setStatus(attempt, "queued");
    expect(await blocker()).toBe("settings_active_invocations");
    await setStatus(attempt, "complete");
    expect(await blocker()).toBe("settings_active_invocations");
    await recover(attempt, "complete");
    expect(await blocker()).toBeNull();
    expect((await pool.query("SELECT parent_status FROM cancelled_dispatch_recoveries WHERE attempt_id=$1 ORDER BY recorded_at", [attempt.id])).rows)
      .toEqual([{ parent_status: "failed" }, { parent_status: "complete" }]);
    // An attempt that is already cleared needs no second receipt.
    await expect(recover(attempt, "complete")).rejects.toThrow("Dispatch recovery failed");
  });

  it("counts a receipt again when the job fails again, but blocks for what the new run left behind", async () => {
    const attempt = await addAttempt("cast_discovery", "failed", "reserved");
    await recover(attempt, "failed");
    await setStatus(attempt, "queued");
    expect(await blocker()).toBe("settings_active_invocations");
    await setStatus(attempt, "failed");
    expect(await blocker()).toBeNull();
    // The new run was cut off too. Its request has a row of its own, which nobody has reviewed.
    const next = (await pool.query(`INSERT INTO prepared_text_physical_attempts(owner_user_id,logical_kind,reservation_key,logical_reservation,plan_hash,
        candidate_ordinal,requested_model,provider_policy,request_payload_hash,request_body,status,dispatched_at)
      SELECT owner_user_id,logical_kind,reservation_key||':retry:1',logical_reservation,plan_hash,candidate_ordinal,requested_model,provider_policy,
        request_payload_hash,request_body,'dispatched',clock_timestamp() FROM prepared_text_physical_attempts WHERE id=$1 RETURNING id`, [attempt.id])).rows[0].id;
    expect((await pool.query("SELECT attempt_id FROM unresolved_text_attempts")).rows).toEqual([{ attempt_id: next }]);
    await recover({ ...attempt, id: next }, "failed");
    expect(await blocker()).toBeNull();
    // A run that used the reviewed attempt itself would change its row.
    await pool.query("UPDATE prepared_text_physical_attempts SET status='dispatched',dispatched_at=clock_timestamp() WHERE id=$1", [attempt.id]);
    expect(await blocker()).toBe("settings_active_invocations");
  });

  it("treats a deleted job as finished: receipts stay valid, and open attempts can be cleared", async () => {
    const remove = (attempt: Attempt) => writeJob(`DELETE FROM ${PARENTS[attempt.kind].table} WHERE id=$1 RETURNING id`, [attempt.parent]);
    for (const kind of KINDS) {
      const reviewed = await addAttempt(kind, "cancelled"), late = await addAttempt(kind, "cancelled");
      await recover(reviewed, "cancelled");
      await remove(reviewed);
      await remove(late);
      expect((await pool.query("SELECT attempt_id,parent_status,recoverable FROM unresolved_text_attempts")).rows, kind)
        .toEqual([{ attempt_id: late.id, parent_status: "deleted", recoverable: true }]);
      await recover(late, "deleted");
      expect(await blocker(), kind).toBeNull();
    }
  });

  it("does nothing when one entry of the manifest is wrong", async () => {
    const right = await addAttempt("story", "completed"), wrong = await addAttempt("story", "completed");
    const entries = [await manifestEntry(right, "completed"), { ...await manifestEntry(wrong, "completed"), row_fingerprint: "0".repeat(32) }];
    expect(() => runDispatchRecovery(entries, "test/interrupted")).toThrow("Manifest does not match");
    expect((await pool.query("SELECT count(*)::int AS n FROM cancelled_dispatch_recoveries WHERE attempt_id=ANY($1::uuid[])", [[right.id, wrong.id]])).rows[0].n).toBe(0);
  });

  it("goes back only while no receipt needs the new rules, and older versions keep their view", async () => {
    const [up, down] = (await readFile(join(migrations, "0177_interrupted_attempt_receipts.sql"), "utf8")).split("-- Down Migration");
    const attempt = await addAttempt("story", "completed");
    await recover(attempt, "completed");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT step");
      await expect(client.query(down!)).rejects.toThrow("Receipts for interrupted provider attempts are in use");
      await client.query("ROLLBACK TO SAVEPOINT step");
      // Receipts cannot be deleted, so this works around their trigger for the test.
      await client.query("SET LOCAL session_replication_role='replica'");
      await client.query("DELETE FROM cancelled_dispatch_recoveries");
      await client.query("SET LOCAL session_replication_role='origin'");
      await client.query(down!);
      await client.query("SELECT 1 FROM cancelled_dispatch_evidence");
      await client.query(up!);
      expect((await client.query("SELECT parent_status FROM unresolved_text_attempts")).rows).toEqual([{ parent_status: "completed" }]);
      await client.query("SELECT 1 FROM cancelled_dispatch_evidence");
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
