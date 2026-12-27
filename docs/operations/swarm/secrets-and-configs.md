# Swarm secrets and configuration

Nexus gets its values in three ways. Passwords and keys are Swarm secrets. The Settings policy is a Swarm config. Everything else is an environment value in the stack.

| Swarm object | Content | Variable that names it |
| --- | --- | --- |
| Secret `infinitequest_database_url_v1` | Address of the database with user and password | `DATABASE_URL_SWARM_SECRET` |
| Secret `infinitequest_credential_encryption_key_v1` | Key that protects the saved provider keys | `CREDENTIAL_ENCRYPTION_KEY_SWARM_SECRET` |
| Secret `infinitequest_settings_management_key_v1` | Key that unlocks the installation Settings page, at least 32 characters | `INSTANCE_SETTINGS_SWARM_SECRET` |
| Config `infinitequest_settings_policy_v1` | Reviewed Settings policy, no secret | `INSTANCE_SETTINGS_SWARM_CONFIG` |

The last two belong to the optional [Settings override](../../runbooks/instance-settings.md#mount-the-files).

A Swarm secret or config cannot change. For a new value, create one with the next number and set its variable to the new name. The path in the container stays the same. Without the first two variables, the stack uses the names without a number, as in earlier releases.

## Load secrets from Bitwarden Secrets Manager

Bitwarden keeps the values, and Swarm gives them to the containers. Nexus never talks to Bitwarden, so it also runs when Bitwarden is not available.

### Prepare Bitwarden once

1. Create a project for Nexus in Secrets Manager.
2. Add one secret for each value, in the Bitwarden web app:

   | Name in Bitwarden | Value |
   | --- | --- |
   | `INFINITEQUEST_DATABASE_URL` | `postgresql://USER:PASSWORD@db.example.internal:5432/DATABASE` with the TLS options of your database. Write special characters in the password [percent-encoded](https://developer.mozilla.org/en-US/docs/Glossary/Percent-encoding). |
   | `INFINITEQUEST_CREDENTIAL_ENCRYPTION_KEY` | For existing data, [the key that this data already uses](./from-compose.md#_1-store-the-encryption-key-in-bitwarden). For an empty database, a new random value of at least 32 characters. |
   | `INFINITEQUEST_SETTINGS_MANAGEMENT_KEY` | A new random value of at least 32 characters. Only with the Settings override. |

3. Create a machine account with **Can read** on this project only, and an access token for it. Bitwarden shows the token once.

Use the web app and not `bws secret create`. That command takes the value as an argument, so the value stays in the shell history.

### Create the Swarm secrets

You need the [Bitwarden Secrets Manager CLI](https://bitwarden.com/help/secrets-manager-cli/) (`bws`) and `jq` on a Linux computer that controls the Swarm. On a computer that is not a manager, set `DOCKER_HOST=ssh://USER@MANAGER` first.

Enter the access token. It does not appear on the screen or in the history:

```bash
read -rsp 'Bitwarden access token: ' BWS_ACCESS_TOKEN && export BWS_ACCESS_TOKEN; echo
```

Outside the US cloud, also set `BWS_SERVER_URL`, for example to `https://vault.bitwarden.eu`.

Load these two functions. They stop when Bitwarden returns an error or an empty value, and they never print the value:

```bash
read_secret() {
  bws secret get "$1" --output json | jq -ej '.value | select(length > 0)'
}

load_secret() {
  local value
  value="$(read_secret "$2")" || { echo "No value for $1. Nothing was created." >&2; return 1; }
  printf '%s' "$value" | docker secret create "$1" - >/dev/null && echo "Created $1"
}
```

Create each secret with its Swarm name and its ID from Bitwarden. `bws secret list --output json | jq -r '.[] | "\(.id)  \(.key)"'` shows the IDs without the values.

```bash
load_secret infinitequest_database_url_v1 "$DATABASE_URL_ID"
load_secret infinitequest_credential_encryption_key_v1 "$ENCRYPTION_KEY_ID"
load_secret infinitequest_settings_management_key_v1 "$MANAGEMENT_KEY_ID"
```

Remove the token from the shell when you are done:

```bash
unset BWS_ACCESS_TOKEN
```

Swarm keeps its own copy of each value. A change in Bitwarden has no effect until you create a new Swarm secret and deploy.

## Set the other values

Copy [`deploy/swarm/nexus.env.example`](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/deploy/swarm/nexus.env.example) to `deploy/swarm/nexus.env` and edit the copy. It lists every value that the stack accepts. Git ignores the copy.

`docker stack deploy` does not read `.env` or `nexus.env`. A missing value silently becomes the default. Load the file in the same shell before **every** deploy:

```bash
set -a; . deploy/swarm/nexus.env; set +a
```

Pin `NEXUS_IMAGE` to a release tag or digest, not `latest`. The other values are explained in [Effective runtime configuration](../../installation/environment-configuration.md).

## Change a secret

**Database password:**

1. Change the address with the new password in Bitwarden, and create `infinitequest_database_url_v2` from it.
2. Set `DATABASE_URL_SWARM_SECRET=infinitequest_database_url_v2` in `nexus.env`.
3. Change the password in PostgreSQL, and deploy immediately. Open connections stay usable, but the old containers cannot open new ones.
4. Check the services. A rollback does not help here, because the old secret holds the old password.
5. Remove the old secret with `docker secret rm`.

**Settings management key:** the same steps, with `INSTANCE_SETTINGS_SWARM_SECRET`.

**Encryption key:** do not replace it as a routine. Nexus cannot convert the saved provider keys to a new key. After a change, nobody can read them, and you must enter every provider key again. If the key has leaked, also create new keys at the providers, because the old ones must count as known.

Keep the old secret until you no longer need `docker service rollback`. The previous version of a service needs it, and Swarm does not warn you when you remove it. Swarm refuses only to remove a secret that the present version uses.

## How the containers read secrets

The stack mounts them in `/run/secrets/` and passes only the path, in `DATABASE_URL_FILE` and `CREDENTIAL_ENCRYPTION_KEY_FILE`. Nexus ignores spaces and line breaks around the value. A value in `DATABASE_URL` or `CREDENTIAL_ENCRYPTION_KEY` wins over the file, so do not set these two in a Swarm.

Bitwarden now holds the only copy of the key outside the Swarm, and Swarm never shows a secret again. Keep a second copy in another safe place, as part of your [recovery set](../backup-restore.md).
