# Upgrade or roll back Swarm

## Upgrade

1. Back up PostgreSQL, assets, and the encryption key.
2. Review migration and backward-compatibility notes.
3. Set `NEXUS_IMAGE` in `nexus.env` to the new immutable tag or digest.
4. Load `nexus.env`, render the stack and [deploy it again](./deploy.md) with the same files as before. Values that are missing in the shell silently become the defaults.
5. Monitor API migration coordination and worker schema waits.

API updates use `start-first`, one task at a time, and roll back on monitored failure. Worker updates use `stop-first` so two worker versions do not process jobs concurrently during replacement.

## Rollback

Swarm can roll a service back to its previous image, configuration and secrets, as long as the old secrets still exist, but it cannot reverse a forward-only database migration. Confirm schema compatibility before invoking rollback.

```bash
docker service rollback infinitequest_infinitequest-api
docker service rollback infinitequest_infinitequest-worker
```

Use exact service names from `docker stack services infinitequest`. Validate readiness, job processing, and asset access after rollback.
