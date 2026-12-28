# Upgrade Nexus

1. Read release notes, migration changes, provider-contract changes, and rollback notes.
2. Back up PostgreSQL, generated assets, and the credential-encryption key.
3. Pin the intended application image or source revision.
4. Render and validate the deployment manifest.
5. Deploy API migration coordination before expecting workers to process the new schema.
6. Verify readiness, migration inventory, provider health, asset access, and one database-backed operation.

Online migrations should be expand/contract compatible with rolling API replicas. Maintenance migrations require explicit review and may prevent a simple image rollback.

For Compose, rebuild and restart with `docker compose up --build`. For Swarm, update `NEXUS_IMAGE` to an immutable tag or digest and follow the stack rollout policy.

## Upgrade to 1.0.0-rc.1

These notes apply to every installation of version 0.1.0. See the [changelog](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CHANGELOG.md) for what is new.

### Before you start

1. Make a [recovery set](./backup-restore.md): the database, pictures, archives and the encryption key. Keep it on another disk or computer, and run the Restore Drill on it.
2. Write down the image or source commit that you run now. You need it to go back. `/api/v1/meta` shows it.
3. Keep your `.env` file, above all `CREDENTIAL_ENCRYPTION_KEY` if it has a value. Without the same key, Nexus cannot read saved provider keys.

### Installations from before 11 November 2026

The database history was combined into one step, `0133_baseline`. A database that has not completed all 133 earlier steps cannot go directly to this release. Update it first to commit [`609f7a0`](https://github.com/cmacnichol/infinite-quest-nexus/commit/609f7a0161d923c41cae02be5ad86db0afcabd2b), the last one before the change, start it once, and then update to this release. See the [deployment runbook](../runbooks/deployment.md#postgresql-baseline-through-migration-0133).

### Settings to check

- **A model server on your computer or in your private network:** list it in `PROVIDER_NETWORK_ALLOWLIST`, for example `host.docker.internal`. Nexus refuses private addresses that are not listed.
- **Opening Nexus from another address:** list the address in `CORS_ALLOWED_ORIGINS`, without a wildcard.
- **PostgreSQL:** `compose.yaml` uses `pgvector/pgvector:0.8.6-pg18-trixie`. Database data stays in the same volume.

### Compose listens only on this computer

This applies to updates from version 0.1.0 with `compose.yaml`. Before, Compose published Nexus on every network of the computer. Now it publishes on `127.0.0.1` only, because Nexus has no login.

- **You use Nexus only on the computer that runs it, or with `compose.local-single-user.yaml`:** you have nothing to do.
- **You reach Nexus from another device, or through a proxy on another computer or in a container:** add this line to `.env` before the update. It keeps the address as it was.

  ```dotenv
  APP_BIND_ADDRESS=0.0.0.0
  ```

  Leave `CORS_ALLOWED_ORIGINS` as it is. Read [what an open address exposes](../installation/network-access.md#open-nexus-to-other-devices), and whether a proxy with a login suits you better.

If you miss this step, other devices can no longer connect. Your data is not affected. Add the line and run `docker compose up -d`.

The example `compose.override.example.yaml` now publishes PostgreSQL on this computer only as well. A copy that you made earlier does not change. A Swarm stack does not change.

### A new start page

Nexus opens at `/app/`. The addresses `/`, `/nexus/` and `/story` lead there. The previous interface is at `/old/`. You have nothing to set. Update bookmarks when it suits you, because the previous interface will be removed in a later version.

### Clothing records

Tracking now records what each character wears, and pictures use it. There is nothing to migrate.

- Turns that were already read are not read again. An existing campaign shows what a character wears after the next recorded change, or after you write it yourself.
- A model that was checked only for an older format uses that format until you check it again.
- The records are not complete. Correct a character's clothing in the cast list when a picture is wrong.

### Go back to the version before

- **From a build of 27 December 2026 with migration `0177`:** there are no new database migrations. Start the earlier image again.
- **From an older version:** migrations only go forward. Restore the recovery set with the version that made it. Everything that you did after the upgrade is lost.
- **To a version without clothing tracking** (before 26 December 2026), before you go back: finish or cancel waiting character tracking jobs, and clear failed turns with the reason `runaway_output`.

## Rollback

For any other release, never assume that reverting the application image also reverts a forward-only database migration. Document a release-specific recovery plan before deployment.
