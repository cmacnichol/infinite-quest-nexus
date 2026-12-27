# Requirements

## Docker Compose

- Docker Desktop or Docker Engine with the Compose plugin
- Linux containers
- At least 2 GB available memory
- Host port 8080 by default
- Network reachability from `infinitequest-app` to the selected external providers

The included database image is `pgvector/pgvector:0.8.6-pg18-trixie`, providing PostgreSQL 18 and pgvector.

## Source workflows

- Node.js 22.19 or newer; the container uses Node.js 26 and CI uses Node.js 24
- The pnpm version in the `packageManager` field of `package.json`; `corepack pnpm` uses it
- A PostgreSQL/pgvector test database for integration tests

## Story providers

Nexus starts without a provider, but story generation requires a reachable compatible text endpoint. Embedding and image endpoints are optional and independently configured.

## Trust boundary

Interactive authentication is not implemented. Compose therefore publishes Nexus only on the computer that runs it. Restrict all deployment modes to the intended trusted network and place appropriate TLS/reverse-proxy controls in front of remotely accessed installations. See [Network access](./network-access.md).
