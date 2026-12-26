# Deploy the Swarm stack

1. Verify external PostgreSQL, pgvector, private DNS, secrets, and shared assets.
2. Limit the [published port](./architecture.md#published-port) with a firewall. It is open on every node, and Nexus has no login.
3. Set an immutable application image and the address that browsers use:

```bash
export NEXUS_IMAGE=ghcr.io/cmacnichol/infinite-quest-nexus:VERSION
export CORS_ALLOWED_ORIGINS=https://nexus.example
```

4. Render the stack:

```bash
docker stack config -c deploy/swarm/stack.yaml >/dev/null
```

5. Deploy:

```bash
docker stack deploy -c deploy/swarm/stack.yaml infinitequest
```

6. Inspect services and tasks:

```bash
docker stack services infinitequest
docker stack ps infinitequest
```

7. Verify API readiness, migration completion, worker database health, shared asset writes, and one database-backed management operation.

The stack does not provision TLS, PostgreSQL, backups, metrics, or the shared filesystem.
