# Configure external PostgreSQL

Swarm requires an existing PostgreSQL service reachable from every node through stable private DNS.

The database must:

- Match the supported PostgreSQL major behavior used by local Compose
- Provide the `vector` extension
- Permit the configured application user to migrate and operate the Nexus schema
- Support the transaction, advisory-lock, and isolation behavior used by jobs and migrations
- Have independent backups and tested restoration
- Enforce network and TLS controls appropriate to the environment

## Prepare the database

Nexus needs the extensions `vector` and `pgcrypto`. An ordinary database user cannot create `vector`, so a database administrator creates the user, the database and both extensions before the first start or the restore:

```sql
CREATE ROLE nexus LOGIN;
\password nexus
CREATE DATABASE nexus OWNER nexus;
\connect nexus
CREATE EXTENSION vector;
CREATE EXTENSION pgcrypto;
```

`\password` and `\connect` are commands of `psql`. For a restore, the server must offer at least the versions of the old one; `SELECT extname, extversion FROM pg_extension` shows them.

## Connections

Size connection capacity for all API and worker pools plus migrations and operator access. The application defaults to 12 connections for each API/all process and 8 for each worker process unless the deployed manifest passes another bounded value. The default stack uses up to 40 connections, and 52 while an update starts a third API container.

Do not publish the database broadly or store its URL in the stack file. Supply it through the [Swarm secret](./secrets-and-configs.md).
