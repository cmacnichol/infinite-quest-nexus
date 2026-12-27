# Troubleshoot operations

## Application never becomes ready

- Check PostgreSQL health and connection credentials.
- Confirm the `vector` extension is installed.
- Inspect migration logs for pending maintenance work or checksum/order problems.
- Confirm the database is reachable from the container network.

## Another device cannot open Nexus or save changes

- If the device cannot connect at all, Nexus probably listens only on the computer that runs it, which is the default. See [Open Nexus to other devices](../installation/network-access.md#open-nexus-to-other-devices).
- If pages open but changes fail with **The browser origin is not allowed.**, add the address in the browser's address bar to `CORS_ALLOWED_ORIGINS`, with `http://` or `https://` and the port, without a path.

## Worker is healthy but jobs do not complete

- Inspect job status, lease age, attempts, and correlation IDs.
- Confirm worker schema verification completed.
- Test the selected role-specific provider from the worker network.
- Confirm model availability and request deadline.
- Verify shared asset writability for image jobs.

## Streaming story appears to restart

1. Filter logs by `generationJobId`.
2. Order the matching events by timestamp.
3. Confirm that only one `turn_generation_provider_started` event has `streaming: true`.
4. Check whether `turn_generation_recovery_started` follows primary validation.
5. Check whether `turn_generation_requeued` is followed by a new claim with an incremented `jobAttempt`.
6. Compare `turn_generation_stream_connected` and `turn_generation_stream_closed` counts to identify browser or network reconnects.
7. Confirm the sequence terminates in exactly one of `turn_generation_completed`, `turn_generation_recoverable`, or `turn_generation_failed`.

A recovery provider call is expected after invalid output. It reports
`streaming: false` and must not replace the browser preview. A durable retry is
different: it creates another worker attempt for the same job. An SSE reconnect
is different again: it creates another connected/closed pair for the same job
without starting another provider call.

## Embeddings fail

Story generation should continue with lexical fallback. Confirm the embedding profile, model capability, prefixes, and batch size, then reindex.

## Images fail

Accepted story turns remain valid. Confirm independent image credentials, model, output format, shared storage permissions, and retry policy. For Sogni, also check account balance or entitlement, active-workflow and rate limits, persisted remote-job state, request timeout, generation deadline, artifact-host restrictions, and whether the chosen workflow honors the requested sensitive-content filter mode. If discovery is empty, try the exact image model ID manually.

## Saved provider key cannot be decrypted

Confirm the deployment has the same credential-encryption key used when the profile was saved. Changing the key is not a credential-rotation procedure; it makes existing ciphertext unreadable. Do not save provider keys until the right key is back.

- **Compose:** check whether `CREDENTIAL_ENCRYPTION_KEY` is still in `.env`. See [Where the key is](../installation/docker-compose.md#where-the-key-is).
- **Swarm:** compare the [check value](./swarm/from-compose.md#_6-deploy-and-check) with the old installation, and check which secret `CREDENTIAL_ENCRYPTION_KEY_SWARM_SECRET` names.

## Swarm containers stop right after the start

Read the last lines of `docker service logs --raw infinitequest_infinitequest-api`.

| Message | Cause |
| --- | --- |
| `settings_policy_required` | The database holds the installation Settings, but the stack was deployed without `instance-settings.override.yaml` |
| `settings_policy_mismatch` | The mounted policy is not the one that was activated |
| `settings_role_mismatch` | `DATABASE_MAX_CONNECTIONS` differs from the policy |
| `settings_deployment_divergence` | A value in `nexus.env` forbids something that the active Settings allow. Often the file was not loaded before the deploy |
| `settings_runtime_roles_missing` | Not all API and worker containers of the policy started. Look at the other service first |

## Settings conversion stops

These answers belong to [step 5 of the move to a Swarm](./swarm/from-compose.md#_5-convert-the-installation-settings).

| Code | What to do |
| --- | --- |
| `settings_runtime_not_drained` | A Nexus process still runs or stopped less than a minute ago. Check the old installation too, then wait and repeat |
| `settings_active_leases` | A job or request was cut off when Nexus stopped. Wait five minutes and repeat. If the answer stays the same, follow [selective offline recovery](../runbooks/deployment.md#http-admission-leases-and-selective-offline-recovery) |
| `settings_active_invocations` | A provider call has no recorded end. [Find it and clear it](../runbooks/instance-settings.md#clear-interrupted-provider-requests). The same code can stop **Apply saved settings and restart** in Compose |
| `settings_operator_initialization_failed` | Usually `DATABASE_URL` is empty in this shell, or the database cannot be reached |
| `settings_seed_inconsistent`, `settings_seed_roles_missing` | The API and worker values differ. Create both again after loading `nexus.env` |

## An imported story has no character

A campaign made from an Infinite Worlds story TXT by an older build can have no selected character. It then cannot be branched. See [Repair story TXT campaigns without a character](../runbooks/story-text-character-repair.md).
