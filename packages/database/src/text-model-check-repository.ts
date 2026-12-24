import { randomUUID } from "node:crypto";
import type { SchemaVerificationV2 } from "../../contracts/src/text-response-format.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";

export type TextModelCheckSubject = Readonly<{
  ownerUserId: string; providerProfileId: string; operation: "cast_discovery";
  /** Changes with everything a check result depends on: address, key, model and request settings. */
  checkKey: string;
}>;
export type StoredTextModelCheck = Readonly<{
  status: "running" | "passed" | "failed"; records: readonly SchemaVerificationV2[]; failureCode: string | null;
  failures: number; retryAt: Date | null; leaseExpiresAt: Date | null; checkedAt: Date | null;
}>;
export type TextModelCheckOutcome = Readonly<{ status: "passed"; records: readonly SchemaVerificationV2[] }
  | { status: "failed"; failureCode: string; retryAfterSeconds: number }>;

/** Results of the short test request that says whether a provider's model can do an operation. Holds no story text. */
export function createTextModelCheckRepository(pool: DatabasePool | DatabaseClient) {
  return {
    /** Null when the model was never checked with these settings. */
    async read(subject: TextModelCheckSubject): Promise<StoredTextModelCheck | null> {
      const row = (await pool.query(`SELECT status,records,failure_code,failures,retry_at,lease_expires_at,checked_at FROM text_model_checks
        WHERE provider_profile_id=$1 AND owner_user_id=$2 AND operation=$3 AND check_key=$4`,
      [subject.providerProfileId, subject.ownerUserId, subject.operation, subject.checkKey])).rows[0];
      return row ? { status: row.status, records: row.records, failureCode: row.failure_code, failures: row.failures,
        retryAt: row.retry_at, leaseExpiresAt: row.lease_expires_at, checkedAt: row.checked_at } : null;
    },
    /** Starts a check. Null while another process runs the same one: only one test request is sent at a time. */
    async claim(subject: TextModelCheckSubject, leaseSeconds: number): Promise<string | null> {
      const token = randomUUID();
      const claimed = await pool.query(`INSERT INTO text_model_checks AS c (provider_profile_id,owner_user_id,operation,check_key,status,lease_token,lease_expires_at)
        SELECT id,owner_user_id,$3,$4,'running',$5::uuid,clock_timestamp()+$6*interval '1 second' FROM provider_profiles WHERE id=$1 AND owner_user_id=$2
        ON CONFLICT (provider_profile_id,operation) DO UPDATE SET check_key=EXCLUDED.check_key,status='running',records='[]'::jsonb,failure_code=NULL,retry_at=NULL,
          failures=CASE WHEN c.check_key=EXCLUDED.check_key THEN c.failures ELSE 0 END,
          lease_token=EXCLUDED.lease_token,lease_expires_at=EXCLUDED.lease_expires_at,updated_at=clock_timestamp()
        WHERE c.status<>'running' OR c.check_key<>EXCLUDED.check_key OR c.lease_expires_at<=clock_timestamp()
        RETURNING lease_token`, [subject.providerProfileId, subject.ownerUserId, subject.operation, subject.checkKey, token, leaseSeconds]);
      return claimed.rowCount ? token : null;
    },
    /** Keeps a check that takes long from being taken over. */
    async renew(subject: TextModelCheckSubject, token: string, leaseSeconds: number): Promise<void> {
      await pool.query(`UPDATE text_model_checks SET lease_expires_at=clock_timestamp()+$4*interval '1 second'
        WHERE provider_profile_id=$1 AND operation=$2 AND lease_token=$3`, [subject.providerProfileId, subject.operation, token, leaseSeconds]);
    },
    /** Stores what the check found. A result that arrives after its lease was taken over is dropped. */
    async finish(subject: TextModelCheckSubject, token: string, outcome: TextModelCheckOutcome): Promise<boolean> {
      const passed = outcome.status === "passed";
      const saved = await pool.query(`UPDATE text_model_checks SET status=$5,records=$6::jsonb,failure_code=$7,
          failures=CASE WHEN $5='passed' THEN 0 ELSE failures+1 END,
          retry_at=CASE WHEN $8::integer IS NULL THEN NULL ELSE clock_timestamp()+$8::integer*interval '1 second' END,
          lease_token=NULL,lease_expires_at=NULL,checked_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE provider_profile_id=$1 AND owner_user_id=$2 AND operation=$3 AND lease_token=$4`,
      [subject.providerProfileId, subject.ownerUserId, subject.operation, token, outcome.status, JSON.stringify(passed ? outcome.records : []),
        passed ? null : outcome.failureCode, passed ? null : outcome.retryAfterSeconds]);
      return saved.rowCount === 1;
    }
  };
}
export type TextModelCheckRepository = ReturnType<typeof createTextModelCheckRepository>;
