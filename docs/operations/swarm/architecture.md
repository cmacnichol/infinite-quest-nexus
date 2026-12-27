# Swarm architecture

The Swarm stack uses the same application image and runtime contract as Compose, but separates roles:

- `infinitequest-api`: replicated stateless HTTP/API and static web serving
- `infinitequest-worker`: replicated durable Story Engine, Chronicle, and image jobs
- External PostgreSQL with pgvector: authoritative state and replica coordination
- External shared filesystem: generated image assets

The stack intentionally contains no PostgreSQL service. API and worker replicas coordinate through the database; they do not depend on sticky sessions, local locks, or process memory for correctness.

The default stack creates an attachable `infinitequest-backend` overlay and publishes API port 8080 through ingress.

## Published port

Compose publishes Nexus only on the computer that runs it. A Swarm cannot do that: it opens the port on every node, on all networks of the node, also on nodes without an API replica. `NEXUS_PORT` changes the port number, and `APP_BIND_ADDRESS` has no effect.

::: warning Nexus has no login
Everyone who can reach one of the nodes on this port can read and change everything. Before you deploy, limit the port to your proxy with a firewall in front of the nodes, and let the proxy ask for a login.
:::

If the proxy is itself a service in the same Swarm, it does not need this port. Copy the stack, remove the `ports` section of the API, and add the network of the proxy to the API service.

Browsers never open a Swarm at `localhost`, so set `CORS_ALLOWED_ORIGINS` to the exact address of the proxy. Without it, pages open, but nothing can be saved. Set `TRUST_PROXY_HOPS=1` behind one HTTPS proxy. Otherwise Nexus does not know that the browser uses HTTPS, and the installation Settings cannot be unlocked. Use it only if nobody can get past the proxy.
