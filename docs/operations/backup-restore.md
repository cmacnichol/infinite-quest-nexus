# Back up and restore Nexus

## Complete recovery set

A useful Recovery Set requires four coordinated components captured for the same recovery point:

1. PostgreSQL, containing authoritative worlds, campaigns, turns, state, and jobs
2. Generated asset storage, containing image files referenced by the database
3. An application-version, database-migration, PostgreSQL/extensions, and runtime-environment inventory sufficient to recreate the compatible deployment
4. The original credential-encryption key, stored separately and securely

Database-only recovery loses generated files. Database and assets without the original key leave stored provider credentials unreadable. A database dump, asset snapshot, and key without the matching application/migration/environment inventory do not establish which executable, schema, extensions, roots, mounts, and non-secret runtime policy can safely restore them.

## Recovery Set versus System Archive

These are separate products with different restore contracts:

| | Operator Recovery Set | System Archive |
| --- | --- | --- |
| Goal | Recover the same installation and its exact operational state after loss. | Move one Current Owner's portable application data to another compatible installation. |
| Contents | Coordinated PostgreSQL, Original Asset storage, application/migration/environment inventory, and separately escrowed credential-encryption material. | Versioned logical worlds, campaigns, accepted history/state, portable settings, and all retained originals. |
| Secrets and access | The operator preserves required encryption material and deployment authority under separate custody. | Credentials, encryption material, sessions, share capabilities, OIDC bindings, and deployment configuration are excluded. |
| Destination | Isolated empty storage with a matching or explicitly compatible application/PostgreSQL/extensions environment. | An initialized, fully migrated installation with its generated initial owner and no authoritative owner data. |
| Compatibility | Restore exact storage first, then use normal reviewed application migrations. | Logical payload adapters handle supported archive versions; it never executes SQL or source migrations. |

A System Archive is unencrypted and cannot recover encrypted provider credentials or exact jobs, leases, model chains, vectors, chunks, thumbnails, host policy, or deployment state. It does not replace this Recovery Set. Conversely, a Recovery Set is not the supported cross-version owner-portability format. See [System data transfer](../nexus-guide/operations/system-data-transfer.md).

## Create a Recovery Set

The parts must describe the same moment, so stop Nexus first. Nexus waits up to ten minutes for running work. These commands are for the root `compose.yaml`; run them in its folder:

```powershell
docker compose stop infinitequest-app
mkdir recovery
docker compose exec -T postgres pg_dump -U infinitequest -d infinitequest -Fc -f /tmp/infinitequest.dump
docker compose cp postgres:/tmp/infinitequest.dump ./recovery/infinitequest.dump
docker run --rm --network none -v infinitequest_infinitequest-assets:/from:ro -v "${PWD}/recovery:/to" pgvector/pgvector:0.8.6-pg18-trixie tar --numeric-owner -C /from -cf /to/assets.tar .
docker run --rm --network none -v infinitequest_infinitequest-archives:/from:ro -v "${PWD}/recovery:/to" pgvector/pgvector:0.8.6-pg18-trixie tar --numeric-owner -C /from -cf /to/archives.tar .
```

Check that the dump can be read, and write down the checksums:

```powershell
docker run --rm --network none -v "${PWD}/recovery:/to" pgvector/pgvector:0.8.6-pg18-trixie sh -c "cd /to && pg_restore --list infinitequest.dump > contents.txt && tar -tf assets.tar > /dev/null && tar -tf archives.tar > /dev/null && sha256sum infinitequest.dump assets.tar archives.tar > SHA256SUMS && echo 'Backup can be read'"
```

Then start Nexus again with `docker compose start infinitequest-app`, unless you are about to [move to a Swarm](./swarm/from-compose.md).

In a Swarm, scale both services to 0 and wait until no container is left. Then use the backup tools of your database server and of the shared storage.

### Save the encryption key

The key is not in the files above. Store it in a password manager such as Bitwarden, away from the backup. In Compose, the key can be in two places: `CREDENTIAL_ENCRYPTION_KEY` in `.env` wins over the key file in the `infinitequest-secrets` volume. If you save the wrong one, you notice it only after a restore. [Copy the key that the application uses](./swarm/from-compose.md#_1-store-the-encryption-key-in-bitwarden), and write down its check value.

### Write down the environment

Record next to the backup:

- the exact application release, commit, image tag, and immutable image digest;
- the applied migration IDs/checksums and PostgreSQL plus required-extension versions;
- the sanitized Compose/Swarm manifest and non-secret environment/config inventory, for a Swarm also the Settings policy file;
- the logical asset/archive roots, volume or mount identities, network topology, and restore ordering; and
- the backup timestamp, consistency procedure, checksums, retention, and restore owner.

Do not put secret values in that inventory. Record the names of the secrets and where they are kept.

## Test the backup

A backup that nobody has restored may not work. This command restores it into a new installation with its own name, checks it, and removes that installation again. Run it from a checkout of the repository, on a computer with Docker and Node.js:

```powershell
node scripts/restore-drill.mjs --backup ./recovery --key-file ./encryption-key.txt
```

`--key-file` names a text file that contains only the encryption key. Save it from your password manager for the test, and delete it afterwards. You can also set `CREDENTIAL_ENCRYPTION_KEY` instead. `--image` chooses another image than `infinitequest-nexus:local`; use the version that you want to run after a loss.

The command only reads the backup. It stops if the target already has data. The test installation cannot reach the internet or your AI servers, and it starts no worker, so no waiting turn or picture runs a second time.

**Saved installation settings.** If your installation keeps its settings in the database, as with `INSTANCE_SETTINGS_ACCESS_MODE=local-single-user` or a Settings policy, the test server runs with standard settings instead. The command says so, and the record names the saved revision. A real restore needs your access mode or your policy file.

| Check | Passed when |
| --- | --- |
| Files | The database dump and both archives can be read, and fit `SHA256SUMS`. If that file is there, it must name all three |
| Story | The campaign with the longest story opens and ends at its last accepted turn |
| Pictures | Every picture file is there with the right size, and five of them load unchanged |
| Chronicle | The search for words of a Chronicle entry finds matching entries |
| Provider keys | Every saved provider key can be read with your encryption key |

A line can also say `not checked`, for example when no provider key is saved. With `--require-all` that counts as a failure.

The result is also written to a file such as `restore-drill-2026-12-27T09-58-17.json`, with the date, the versions, the numbers of worlds, campaigns, turns and pictures, and each check. It contains no keys, titles or story text. Keep it with your notes, not in the backup folder.

You need free disk space for a second copy of the database and the pictures.

## Restore

Restore into empty storage, never over the only production copy. Use the release that made the backup, or a newer one that supports it.

To restore into a Swarm, follow [Move from Compose to a Swarm](./swarm/from-compose.md) from step 4.

To restore into Compose, use another project name and another port. Then the running installation is not touched:

```powershell
$env:APP_PORT = '8099'
docker compose -p nexus-restore up -d --wait postgres
docker compose -p nexus-restore cp ./recovery/infinitequest.dump postgres:/tmp/infinitequest.dump
docker compose -p nexus-restore exec -T postgres pg_restore -U infinitequest -d infinitequest --no-owner --exit-on-error --single-transaction /tmp/infinitequest.dump
docker compose -p nexus-restore create infinitequest-app
docker run --rm --network none -v nexus-restore_infinitequest-assets:/to -v "${PWD}/recovery:/from:ro" pgvector/pgvector:0.8.6-pg18-trixie tar --numeric-owner -C /to -xf /from/assets.tar
docker run --rm --network none -v nexus-restore_infinitequest-archives:/to -v "${PWD}/recovery:/from:ro" pgvector/pgvector:0.8.6-pg18-trixie tar --numeric-owner -C /to -xf /from/archives.tar
```

If `pg_restore` reports an error, it leaves the database empty. Stop and correct the cause before you go on.

Set the original key as `CREDENTIAL_ENCRYPTION_KEY` in `.env`. Without it, Compose creates a new key and says nothing.

::: warning A copy continues waiting jobs
Turns and pictures that were waiting at the time of the backup start as soon as the copy runs. If the original also runs, the provider charges you twice. For a test copy, cancel the waiting work before the first start:

```sql
UPDATE image_jobs SET status = 'cancelled', completed_at = now(), updated_at = now(),
  error_code = 'restore_test', error_message = 'Cancelled in a restored test copy.'
WHERE status = 'queued';
UPDATE generation_jobs
SET streaming_segments_state = streaming_segments_state - 'provisionalIllustrationReconciliation'
WHERE streaming_segments_state->>'provisionalIllustrationReconciliation' = 'pending';
```

Also look for rows in `generation_jobs` that still wait. Do not run this in the installation that you want to keep.
:::

Start it, and open it at port 8099:

```powershell
docker compose -p nexus-restore up -d --wait
```

If the copy cannot reach an AI server in your own network, Docker may have given the new network the same address range. Set another `subnet` for `infinitequest-backend` in a Compose override.

When you are done, remove the copy with its data and the port from this window. Check the project name in the first command, because `--volumes` deletes the data for good:

```powershell
docker compose -p nexus-restore down --volumes
Remove-Item Env:APP_PORT
```

## Check a restore

`/health/ready` is not enough. It reports ready with a wrong key, without a key, and with missing files. Check these points in the application:

| Check | How |
| --- | --- |
| Data | The numbers of worlds, campaigns and turns are the same as before |
| Story | The last turn of a campaign that you know is there |
| Pictures | Several old pictures open, also in the largest size |
| Encryption key | The [check value of the key](./swarm/from-compose.md#_1-store-the-encryption-key-in-bitwarden) is the same as before |
| Providers | In each provider profile, the list of models loads |
| New work | One new turn works. Only in the installation that you keep, or with a test provider |

If every provider with a key fails, the key is wrong. **Do not save any provider key** until you have corrected it. If only a local AI server fails, compare `PROVIDER_NETWORK_ALLOWLIST` with the old installation.

Restored picture files have new device numbers, inodes and change times. Nexus then checks the length and SHA-256 hash of a picture before it sends it ([ADR 0064](../architecture/0064-restored-picture-files.md)). Older releases refuse these files, and every restored picture fails with status 500. Restore with a release that contains this change.

::: info What has been tested
Every night, a test on Linux makes a backup of the current version with invented data and restores it with the command above. It also restores a backup from an older version (migration 0166), and checks that a wrong or missing key, a damaged database dump, an incomplete checksum file and missing pictures are refused.

On 26 December 2026 we also restored a copy of a large installation into Compose and into a Swarm with one node: all 2,736 picture requests worked, and all saved provider keys could be read. We have not tested several nodes with real shared storage such as NFS or CephFS, nor a new turn in a restored copy.

This does not test your backup. [Test it yourself](#test-the-backup), and again after each change of your setup. A successful System Archive import does not replace this test.
:::
