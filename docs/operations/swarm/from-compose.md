# Move from Compose to a Swarm

This page moves an existing Compose installation, with its worlds, campaigns, pictures and saved provider keys, to the [Swarm stack](./architecture.md).

::: warning Practise first
Do the whole move once with a copy of your data, on a network that cannot reach your AI providers. A copy continues waiting jobs as soon as it starts, and that can cost money.
:::

Run the `powershell` commands in the Compose folder on the old computer. Run the `bash` commands on a Swarm manager, in a checkout of this repository. The manager needs `jq`, `bws`, and the PostgreSQL 18 programs `psql` and `pg_restore`.

## What changes

| Setting in Compose | In the Swarm |
| --- | --- |
| `POSTGRES_PASSWORD`, and the database address that Compose builds from it | Swarm secret, named in `DATABASE_URL_SWARM_SECRET` |
| `CREDENTIAL_ENCRYPTION_KEY`, or the key file that Compose created | Swarm secret, named in `CREDENTIAL_ENCRYPTION_KEY_SWARM_SECRET`. **The value must stay the same.** |
| `INSTANCE_SETTINGS_ACCESS_MODE=local-single-user` | Not possible. A Settings policy and a management key replace it, see [step 5](#_5-convert-the-installation-settings) |
| `APP_PORT` | `NEXUS_PORT` |
| `APP_BIND_ADDRESS` | Has no effect. The port is open on [every node](./architecture.md#published-port) |
| `CORS_ALLOWED_ORIGINS` | Required: the address that browsers use |
| `TRUST_PROXY_HOPS` | `1` behind one HTTPS proxy. Without it, the Settings page cannot be unlocked |
| `PROVIDER_NETWORK_ALLOWLIST` | Take it over, without `host.docker.internal`. That name does not reach your computer from a Swarm. Use the name or address of the AI server, also in its provider profile |
| `WORKER_GENERATION_CONCURRENCY` | Counts for each worker. With two workers, half of the old value gives the same total |
| `DATABASE_MAX_CONNECTIONS` | Do not take it over. In the stack it applies to the workers only, and its default of 8 is enough for up to 4 generations for each worker |
| `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION`, `STORY_MEMORY_CAPABILITY`, `STORY_MEMORY_ENFORCE_ENABLED`, `HISTORY_COVERAGE_ENABLED`, `CSP_IMAGE_ALLOWED_ORIGINS` | Same name in `nexus.env` |
| `AI_AUTHORING_JOBS_ENABLED`, `WORLD_SHARING_ENABLED`, `TEXT_PROVIDER_CONCURRENCY`, all `CAST_…` | Same name in `nexus.env`, with the values from [step 2](#_2-write-down-the-settings-in-use) and not from `.env` |
| `LOG_LEVEL`, `WORKER_POLL_INTERVAL_MS`, `API_…`, `ARCHIVE_…`, `CAMPAIGN_ARCHIVE_…` and `SYSTEM_ARCHIVE_…` limits | The stack does not pass them. Step 5 takes them over in the Settings policy |
| `SYSTEM_ARCHIVE_ENABLED` | Always off in the Swarm. Export a System Archive before the move if you want one |
| `COMPOSE_FILE`, `COMPOSE_PATH_SEPARATOR`, `AI_AUTHORING_CITATION_DEBUG_JOB_ID` | Leave out |
| `DATABASE_URL`, `WEB_ROOT`, `LEGACY_INDEX_PATH` in an old `.env` | Leave out. Compose does not use them |

## 1. Store the encryption key in Bitwarden

Nexus uses `CREDENTIAL_ENCRYPTION_KEY` if it has a value, and otherwise the key file in the `infinitequest-secrets` volume. An installation can have both, and then the file is **not** the right key. Copy the key that the running application uses:

```powershell
docker compose exec -T infinitequest-app node -e "process.stdout.write((process.env.CREDENTIAL_ENCRYPTION_KEY||'').trim()||require('fs').readFileSync(process.env.CREDENTIAL_ENCRYPTION_KEY_FILE,'utf8').trim())" | Set-Clipboard
```

Paste it into the Bitwarden secret `INFINITEQUEST_CREDENTIAL_ENCRYPTION_KEY`. Then empty the clipboard and, if you use it, the clipboard history of Windows (<kbd>Win</kbd>+<kbd>V</kbd>).

Write down the check value of the key. It does not reveal the key, and you compare it after the move:

```powershell
docker compose exec -T infinitequest-app node -e "const k=(process.env.CREDENTIAL_ENCRYPTION_KEY||'').trim()||require('fs').readFileSync(process.env.CREDENTIAL_ENCRYPTION_KEY_FILE,'utf8').trim();console.log(require('crypto').createHmac('sha256',k).update('nexus-key-check').digest('hex').slice(0,16))"
```

::: danger Do not share a plain SHA-256 of the key
Nexus encrypts with exactly that hash. Anyone who has it can read the saved provider keys. Use the check value above.
:::

Then add the other values and create the Swarm secrets as described in [Load secrets from Bitwarden Secrets Manager](./secrets-and-configs.md#load-secrets-from-bitwarden-secrets-manager).

## 2. Write down the settings in use

Settings that were saved on the Settings page win over `.env`. This command shows the values that Nexus really uses. It needs PowerShell 7:

```powershell
docker compose exec -T infinitequest-app node /app/dist/services/runtime/src/settings-operator-cli.js export-rollback > settings-export.json
```

The file has no secrets. Copy it to the manager.

If the file says `"status":"error"`, the installation takes its settings only from `.env`. Then use the values in `.env`, and leave out step 5 and the Settings override in step 6.

**Look for unfinished provider calls now**, while Nexus still runs. One such call stops the conversion in step 5, when Nexus is already offline:

```powershell
docker compose exec -T postgres psql -U infinitequest -d infinitequest -c "SET TIME ZONE 'UTC'" -c "SELECT a.id, a.logical_kind, a.reserved_at FROM prepared_text_physical_attempts a WHERE a.status IN ('reserved','dispatched') AND a.reserved_at < now() - interval '1 hour' AND NOT EXISTS (SELECT 1 FROM cancelled_dispatch_recoveries r JOIN cancelled_dispatch_evidence e USING (attempt_id, owner_user_id, parent_job_id, logical_kind, attempt_sha256) WHERE r.attempt_id = a.id)"
```

The answer must be `(0 rows)`. A row is a call that was cut off when Nexus stopped. If there are rows, do not stop Nexus for the move yet:

- For a call whose job was cancelled, use the [recovery of cancelled dispatches](../../runbooks/instance-settings.md#local-single-user-installation).
- This release has no tool for a call whose job has another status, or for one that was recovered before a later update changed the table. Do not change the table by hand. [Report it](https://github.com/cmacnichol/infinite-quest-nexus/issues) and wait for a release that handles it.

Create `deploy/swarm/nexus.env` from the example and fill it in with the table above. This command prints the lines that come from the export:

```bash
jq -r '.environment | to_entries[] | select(.key | test("^(CAST_|AI_AUTHORING_JOBS|WORLD_SHARING|TEXT_PROVIDER)")) | "\(.key)=\(.value)"' settings-export.json
```

## 3. Stop Nexus and take the recovery set

Let running work finish. Then create a [recovery set](../backup-restore.md#create-a-recovery-set). It stops the application first. Leave it stopped until you have accepted or given up the move: turns that you play in the old installation after this point do not reach the Swarm.

Copy the recovery set to the manager, for example to `recovery/`.

## 4. Restore the data

**Database.** Prepare the [external PostgreSQL](./external-postgresql.md#prepare-the-database) with an empty database, its own user, and both extensions. The restore leaves the extensions out, because only a database administrator can create them:

```bash
DATABASE_URL="$(read_secret "$DATABASE_URL_ID")" && export DATABASE_URL || echo 'No database address. Stop here.'
pg_restore --list recovery/infinitequest.dump | grep -v ' EXTENSION ' > restore.list
pg_restore --dbname "$DATABASE_URL" --no-owner --no-comments --exit-on-error --single-transaction \
  --use-list restore.list recovery/infinitequest.dump && echo 'Database restored'
```

After an error, the database is still empty. Correct the cause and run the command again. Never restore into a database that already has tables.

**Pictures and archives.** Unpack them on the [shared storage](./shared-assets.md), and give them to the user of the container:

```bash
root=/srv/docker/appdata/infinite-quest-nexus
mkdir -p "$root/assets" "$root/archives"
tar --numeric-owner -C "$root/assets" -xf recovery/assets.tar
tar --numeric-owner -C "$root/archives" -xf recovery/archives.tar
chown -R 10001:10001 "$root/assets" "$root/archives"
```

## 5. Convert the installation Settings

The old installation ran API and worker in one process on one computer. The Swarm runs two of each and needs a policy that says so. Without it, every container stops with `settings_policy_required`.

All Nexus processes of this database must be stopped, also the old one.

1. Load the values of the stack, and define a function for the Settings operator. It runs in a temporary container:

   ```bash
   set -a; . deploy/swarm/nexus.env; set +a
   operator() {
     docker run --rm -i --network host --env-file "$1.env" -e DATABASE_URL -v "$PWD:/op:ro" \
       --entrypoint node "$NEXUS_IMAGE" /app/dist/services/runtime/src/settings-operator-cli.js "${@:2}"
   }
   ```

2. Combine the exported settings with the values of the stack. The stack wins. Warnings that something only applies in Swarm mode are normal:

   ```bash
   docker compose -f deploy/swarm/stack.yaml config --format json > stack.json
   for role in api worker; do
     jq -r --arg service "infinitequest-$role" --slurpfile old settings-export.json '
       ($old[0].environment
         + (.services["infinitequest-worker"].environment | del(.DATABASE_MAX_CONNECTIONS))
         + .services[$service].environment
         + { INSTANCE_SETTINGS_POLICY_FILE: "/op/policy.json" })
       | to_entries[] | select(.key | endswith("_KEY_FILE") or . == "DATABASE_URL_FILE" | not)
       | "\(.key)=\(.value)"' stack.json > "$role.env"
     operator "$role" export-seed > "seed-$role.json"
   done
   ```

3. Create the policy for two API and two worker containers. During an update, Swarm starts a third API container, so the policy must allow it:

   ```bash
   jq -s '[.[0], .[0], .[1], .[1]]' seed-api.json seed-worker.json > role-seeds.json
   operator api create-policy --input /op/role-seeds.json \
     --installation-id "$(jq -r .installationId settings-export.json)" > policy-created.json
   jq 'if .status == "error" then error(.code) else
     (.expectedRoles[] | select(.role == "api")).maximumReplicas = 3 end' policy-created.json > policy.json
   ```

   This policy allows exactly the present values, so the Settings page can show them but not change them. To allow changes, [widen the limits](../../runbooks/instance-settings.md#capture-the-installation-and-review-policy) in `policy.json` now. For example, this allows 1 to 4 generations for each worker:

   ```bash
   jq '.numericBounds.workerGenerationConcurrency = { min: 1, max: 4 }' policy.json > policy-wide.json && mv policy-wide.json policy.json
   ```

4. Stage the settings, check them, and activate them:

   ```bash
   state() { psql "$DATABASE_URL" -Atc "SELECT $1 FROM instance_settings_state"; }
   jq .snapshot seed-api.json > proposal.json
   operator api propose --input /op/proposal.json --expected-requested "$(state requested_revision)"
   operator api validate
   operator api activate --expected-active "$(state active_revision)" --expected-requested "$(state requested_revision)" \
     --expected-epoch "$(state activation_epoch)" --maintenance maintenance/move-to-swarm
   ```

   Each command must answer `"status":"ok"`. If the last one answers with an error, see [Settings conversion stops](../troubleshooting.md#settings-conversion-stops).

5. Store the policy in the Swarm:

   ```bash
   docker config create infinitequest_settings_policy_v1 policy.json
   ```

   In `nexus.env`, remove the `#` in front of `INSTANCE_SETTINGS_SWARM_CONFIG` and `INSTANCE_SETTINGS_SWARM_SECRET`.

## 6. Deploy and check

Limit the [published port](./architecture.md#published-port) first. Then deploy with the Settings override:

```bash
set -a; . deploy/swarm/nexus.env; set +a
docker stack deploy -c deploy/swarm/stack.yaml -c deploy/swarm/instance-settings.override.yaml infinitequest
```

Always deploy with both files from now on. Without the override, the containers do not start.

1. Wait until `docker stack services infinitequest` shows `2/2` twice.
2. Compare the check value of the key with the one from step 1. Run this on a node that has an API container:

   ```bash
   docker exec "$(docker ps -q -f name=infinitequest_infinitequest-api | head -1)" node -e "const k=(process.env.CREDENTIAL_ENCRYPTION_KEY||'').trim()||require('fs').readFileSync(process.env.CREDENTIAL_ENCRYPTION_KEY_FILE,'utf8').trim();console.log(require('crypto').createHmac('sha256',k).update('nexus-key-check').digest('hex').slice(0,16))"
   ```

   **Do not skip this.** Nexus starts normally with a wrong key and reports that it is ready.
3. Do the other [checks after a restore](../backup-restore.md#check-a-restore).
4. Correct the provider profiles that used `host.docker.internal`.
5. Play one turn, and create one picture if you use pictures.

Then remove the files with your settings and the values in the shell:

```bash
rm -f stack.json api.env worker.env seed-*.json role-seeds.json proposal.json policy-created.json restore.list
unset DATABASE_URL BWS_ACCESS_TOKEN
```

Keep `policy.json`. You need it for the next change.

## Go back

Until you accept the move, remove the stack with `docker stack rm infinitequest` and start the old installation with `docker compose up -d`. It continues from the moment when you stopped it. Turns that you played in the Swarm are not in it.

Never let both installations run at the same time. Both would continue the same waiting jobs, and the provider would charge you twice.

When you have accepted the move, keep the old volumes until you have a tested backup of the Swarm.
