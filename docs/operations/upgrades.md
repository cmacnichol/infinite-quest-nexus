# Upgrade Nexus

1. Read release notes, migration changes, provider-contract changes, and rollback notes.
2. Back up PostgreSQL, generated assets, and the credential-encryption key.
3. Pin the intended application image or source revision.
4. Render and validate the deployment manifest.
5. Deploy API migration coordination before expecting workers to process the new schema.
6. Verify readiness, migration inventory, provider health, asset access, and one database-backed operation.

Online migrations should be expand/contract compatible with rolling API replicas. Maintenance migrations require explicit review and may prevent a simple image rollback.

For Compose, rebuild and restart with `docker compose up --build`. For Swarm, update `NEXUS_IMAGE` to an immutable tag or digest and follow the stack rollout policy.

## Compose listens only on this computer

This applies to updates from version 0.1.0 with `compose.yaml`. Before, Compose published Nexus on every network of the computer. Now it publishes on `127.0.0.1` only, because Nexus has no login.

- **You use Nexus only on the computer that runs it, or with `compose.local-single-user.yaml`:** you have nothing to do.
- **You reach Nexus from another device, or through a proxy on another computer or in a container:** add this line to `.env` before the update. It keeps the address as it was.

  ```dotenv
  APP_BIND_ADDRESS=0.0.0.0
  ```

  Leave `CORS_ALLOWED_ORIGINS` as it is. Read [what an open address exposes](../installation/network-access.md#open-nexus-to-other-devices), and whether a proxy with a login suits you better.

If you miss this step, other devices can no longer connect. Your data is not affected. Add the line and run `docker compose up -d`.

The example `compose.override.example.yaml` now publishes PostgreSQL on this computer only as well. A copy that you made earlier does not change. A Swarm stack does not change.

## Rollback

Never assume reverting the application image also reverts a forward-only database migration. Document a release-specific recovery plan before deployment.
