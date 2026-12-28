# Install from the published image

This installs Nexus and its database with Docker Compose, from the image that each release publishes. You need no copy of the repository and you build nothing. To build from source instead, see [Install with Docker Compose](./docker-compose.md). For a Swarm, see [Deploy the Swarm stack](../operations/swarm/deploy.md).

You need Docker with Linux containers and the Compose plugin.

::: info From 1.0.0-rc.1
The files and the image below exist once `1.0.0-rc.1` is released.
:::

## 1. Get the two files

Make a folder for the installation and download the files into it. Its name is free; Compose names the containers and volumes `infinitequest` either way.

On Windows, in PowerShell:

```powershell
New-Item -ItemType Directory nexus; Set-Location nexus
```

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cmacnichol/infinite-quest-nexus/v1.0.0-rc.1/deploy/compose/compose.yaml -OutFile compose.yaml
```

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/cmacnichol/infinite-quest-nexus/v1.0.0-rc.1/deploy/compose/.env.example -OutFile .env
```

On Linux or macOS:

```bash
mkdir nexus && cd nexus
base=https://raw.githubusercontent.com/cmacnichol/infinite-quest-nexus/v1.0.0-rc.1/deploy/compose
curl -fsSLo compose.yaml "$base/compose.yaml"
curl -fsSLo .env "$base/.env.example"
```

## 2. Set the password

Edit `.env`:

- `POSTGRES_PASSWORD`: a password for the database. Use letters and digits only.
- `PROVIDER_NETWORK_ALLOWLIST`: set it when your model server is on this computer or in your private network. With Docker Desktop, use `host.docker.internal` for this computer.

`.env.example` explains the other lines. Every setting in [Environment configuration](./environment-configuration.md) that `compose.yaml` names can go in `.env`.

## 3. Start

```powershell
docker compose up -d
```

Open `http://localhost:8080/health/ready`. It answers with `"status":"ready"` when Nexus has reached its database. Then open `http://localhost:8080/` and continue with [Connect Nexus to the model](../getting-started/quick-start.md#_4-connect-nexus-to-the-model).

Nexus has no login, so only this computer can open it. Before you change that, read [Open Nexus to other devices](./network-access.md#open-nexus-to-other-devices).

## Back up the encryption key

Nexus creates a key for saved provider keys on the first start and keeps it in the `infinitequest-secrets` volume. Keep a copy outside Docker, for example in a password manager:

```powershell
docker compose exec infinitequest-app cat /var/lib/infinitequest/secrets/credential-encryption-key
```

See [Back up and restore](../operations/backup-restore.md) before you rely on your stories.

## Update

Read the [upgrade notes](../operations/upgrades.md) and back up. Set the new version in `NEXUS_IMAGE` in `.env`, then:

```powershell
docker compose pull
```

```powershell
docker compose up -d
```

## Stop

```powershell
docker compose down
```

This keeps the four volumes with your data. `docker compose down --volumes` deletes them.

## An existing source installation

Both routes use the project name `infinitequest`, so they share the same volumes. To change an installation that was built from source to the published image, keep its `.env`, add `NEXUS_IMAGE`, and use this `compose.yaml` in place of the repository's. Back up first. Do not run both from two folders at once.
