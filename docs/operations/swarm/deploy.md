# Deploy the Swarm stack

For an existing Compose installation, follow [Move from Compose to a Swarm](./from-compose.md) instead.

The stack runs the published image, `ghcr.io/cmacnichol/infinite-quest-nexus:1.0.0-rc.1`. You need no copy of the repository. On the manager, make a folder and download the files (they exist once `1.0.0-rc.1` is released):

```bash
mkdir -p nexus/deploy/swarm && cd nexus
base=https://raw.githubusercontent.com/cmacnichol/infinite-quest-nexus/v1.0.0-rc.1/deploy/swarm
for file in stack.yaml nexus.env.example instance-settings.override.yaml; do
  curl -fsSLo "deploy/swarm/$file" "$base/$file"
done
```

1. Prepare [external PostgreSQL](./external-postgresql.md), private DNS, and the [shared storage](./shared-assets.md).
2. Limit the [published port](./architecture.md#published-port) with a firewall. It is open on every node, and Nexus has no login.
3. [Create the Swarm secrets](./secrets-and-configs.md#load-secrets-from-bitwarden-secrets-manager).
4. Copy `deploy/swarm/nexus.env.example` to `deploy/swarm/nexus.env`. Set at least an immutable `NEXUS_IMAGE`, the address that browsers use in `CORS_ALLOWED_ORIGINS`, and the names of the secrets.
5. Load the values, and check that the stack can be read:

```bash
set -a; . deploy/swarm/nexus.env; set +a
docker stack config -c deploy/swarm/stack.yaml >/dev/null
```

6. Deploy:

```bash
docker stack deploy -c deploy/swarm/stack.yaml infinitequest
```

7. Inspect services and tasks. The first command succeeds even when Swarm rolls a service back afterwards:

```bash
docker stack services infinitequest
docker stack ps infinitequest
docker service inspect --format '{{.Spec.Name}} {{with .UpdateStatus}}{{.State}}{{end}}' infinitequest_infinitequest-api infinitequest_infinitequest-worker
```

8. Verify API readiness, migration completion, worker database health, shared asset writes, and one database-backed management operation.

An installation that keeps its Settings in the database needs a second file in steps 5 and 6: `-c deploy/swarm/instance-settings.override.yaml`. See [installation Settings](../../runbooks/instance-settings.md#mount-the-files).

The stack does not provision TLS, PostgreSQL, backups, metrics, or the shared filesystem.
