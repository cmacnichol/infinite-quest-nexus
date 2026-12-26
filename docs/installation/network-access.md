# Network access

## Browser to Nexus

By default, Compose publishes Nexus on `127.0.0.1`, host port 8080. Only the computer that runs Nexus can open it, for example at `http://localhost:8080/app/`. Other devices cannot connect.

## Open Nexus to other devices

::: warning Nexus has no login
Everyone who can reach the address can read, change and delete every world and campaign, change provider profiles, and cause costs at your providers. No Nexus setting prevents that. The protection has to come from somewhere else: a proxy with a login, a VPN, or a network where you trust every person and device. Never forward a port from the internet straight to Nexus.
:::

### Through a proxy with a login

This is the safer way. Keep the default address and run the proxy directly on the same computer, with HTTPS and a login. It forwards to `http://127.0.0.1:8080`, so other devices reach only the proxy.

Add the address that browsers use to `.env`:

```dotenv
CORS_ALLOWED_ORIGINS=https://nexus.example
```

A proxy on another computer cannot reach `127.0.0.1` here, and one in a container often cannot either. It needs `APP_BIND_ADDRESS` as described below, and a firewall rule that lets only the proxy in.

### Directly, on a trusted network

Add both settings to `.env`:

```dotenv
APP_BIND_ADDRESS=0.0.0.0
CORS_ALLOWED_ORIGINS=http://nexus.example:8080
```

| Setting | Value |
| --- | --- |
| `APP_BIND_ADDRESS` | `0.0.0.0` opens Nexus on every network of this computer. One address of this computer opens it on that network only. `localhost` then stops working, so use that address on this computer too. |
| `CORS_ALLOWED_ORIGINS` | The address that browsers use: name or IP address, with `http://` and the port, without a path. Separate several addresses with commas. Without it, pages open, but Nexus refuses every change with **The browser origin is not allowed.** |

Apply them:

```powershell
docker compose up -d
```

On the other device, open `http://nexus.example:8080/app/` with your own address and create a draft world. If the page opens and the world is saved, both settings are right.

Also check these points:

- **Firewall:** the firewall of this computer must let the port in. With Docker Engine on Linux, a published port is open even if `ufw` blocks it, so `ufw` does not protect Nexus.
- **Installation Settings:** `INSTANCE_SETTINGS_ACCESS_MODE=local-single-user` works only on this computer. In this mode Nexus does not start with another `APP_BIND_ADDRESS`. For other devices, use [Operator Unlock over HTTPS](./docker-compose.md#local-single-user-settings).
- **No encryption:** plain HTTP sends everything readable over the network, including an API key that you enter. Browsers also block the clipboard there, so copy and paste buttons do not work.
- **Interface:** use the pages under `/app/`. Over plain HTTP, some actions under `/nexus/` fail.

In a Swarm, the port is open by default. See [Swarm architecture](../operations/swarm/architecture.md#published-port).

## Application to PostgreSQL

Compose uses service DNS name `postgres` on the private `infinitequest-backend` network, which Compose names `<project>_infinitequest-backend` (`infinitequest_infinitequest-backend` by default). The base file and the local single-user overlay use the same network name. Test overlays can specify separate networks. PostgreSQL is not host-published unless the development override is explicitly enabled.

## Worker to providers

Provider base URLs must be reachable from the application container in Compose and from every eligible worker node in Swarm. Browser reachability alone is insufficient.

Docker Desktop commonly exposes host services as `host.docker.internal`. Swarm does not guarantee this name; use stable private DNS.

## CORS

By default, Nexus accepts changes only from pages opened at `localhost`, `127.0.0.1` or `[::1]`. List every other address in `CORS_ALLOWED_ORIGINS`, also when the page and the API share it. Entries must be exact, and wildcards are rejected. This is not a login: programs other than browsers ignore it.
