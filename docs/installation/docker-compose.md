# Install with Docker Compose

These steps build Nexus from a copy of the repository. To run a released version without one, see [Install from the published image](./published-image.md).

## Configure

```powershell
Copy-Item .env.example .env
notepad .env
```

Set:

- `POSTGRES_PASSWORD` to a unique database password
- `APP_PORT` when host port 8080 is unavailable
- `PROVIDER_NETWORK_ALLOWLIST` when your model server is on this computer or in your private network. With Docker Desktop, use `host.docker.internal` for this computer

Nexus has no login, so only this computer can open it. To use it from another device, read [Open Nexus to other devices](./network-access.md#open-nexus-to-other-devices) first.

After a change in `.env`, run `docker compose up -d`. `docker compose restart` does not read the file again.

## Start

```powershell
docker compose up --build
```

Compose starts `postgres`, waits for its health check, then starts `infinitequest-app` with role `all`. The application applies online migrations before listening and retries database readiness with bounded waits.

Docker Compose generates and persists a local credential-encryption key on first start. Supply `CREDENTIAL_ENCRYPTION_KEY` only when restoring an existing local deployment or when the operator needs to control the value. Back it up securely: changing or losing it makes saved provider credentials unreadable.

### Where the key is

- **`CREDENTIAL_ENCRYPTION_KEY` has a value in `.env`:** Nexus uses it, also when the volume contains a generated key.
- **It is missing or empty:** Nexus uses the generated key in the `infinitequest-secrets` volume, and creates one if there is none.

::: warning Do not remove the line from `.env`
Nexus then changes to the generated key without a message. It starts normally, but it can no longer read any saved provider key. The same happens if you give the value only in the shell and later start Compose without it.
:::

[Copy the key that Nexus uses](../operations/swarm/from-compose.md#_1-store-the-encryption-key-in-bitwarden) to Bitwarden or another password manager. In Compose, this copy is a backup: Nexus reads the key from `.env` or from the volume. In a Swarm, the key is a [Swarm secret loaded from Bitwarden](../operations/swarm/secrets-and-configs.md).

## Local single-user Settings

For a personal installation on this computer, use the local override with the same project name and database password as your existing Compose deployment:

```powershell
docker compose -f compose.yaml -f compose.local-single-user.yaml up -d --build
```

Open `http://127.0.0.1:8080/app/settings?section=diagnostics` (use your published `APP_PORT` if different). The override sets `INSTANCE_SETTINGS_ACCESS_MODE=local-single-user`, publishes the app on IPv4 loopback only, and uses a project-specific backend network. Anyone who can use the local app can edit installation Settings. Keep other containers off its private network. Use the same pair of Compose files for later operations on this deployment.

On first use, the combined API/worker process seeds Settings from its effective configuration. A Save records a requested revision under the initial owner's identity. Select **Apply saved settings and restart** to drain the combined service and activate the saved revision. Keep the page open to see when the restarted app is ready and serving that revision. See the [installation Settings runbook](../runbooks/instance-settings.md) for existing installations and activation.

For a reverse-proxied deployment, use the standard management configuration. Terminate HTTPS at the proxy, keep the backend HTTP listener private, and forward the public host and scheme. The browser uses HTTPS and Operator Unlock; the app container can serve HTTP.

## Move to a Swarm

[Move from Compose to a Swarm](../operations/swarm/from-compose.md) shows what happens to each setting, and how to take the data and the key with you.

## Open

- Nexus: `http://localhost:8080/`
- Liveness: `http://localhost:8080/health/live`
- Readiness: `http://localhost:8080/health/ready`

Replace `8080` with the configured host `APP_PORT`.

::: tip Previous interface
The previous interface is still at `http://localhost:8080/old/` as a way back. It will be removed in a later version.
:::

## Stop

```powershell
docker compose down
```

This removes containers and the network but preserves all four named volumes: database, assets, archives, and the generated encryption key. See [Storage layout](./storage.md).
