# Security posture

Infinite Quest Nexus is currently a pre-authentication single-user service. The server resolves requests to `initial-owner`; this is not proof that a caller is that owner.

## Required operator controls

- Restrict browser, API, database, and provider access to the intended trusted network. Compose publishes Nexus only on the computer that runs it; [opening it](../installation/network-access.md#open-nexus-to-other-devices) is a separate step. A Swarm publishes it [on every node](./swarm/architecture.md#published-port).
- Add operator-managed TLS and reverse-proxy controls for remote access.
- Use separate database, encryption, text, embedding, and image secrets.
- Back up the credential-encryption key outside PostgreSQL and assets.
- Limit CORS to reviewed origins where the manifest injects that setting.
- Keep PostgreSQL unpublished unless temporary trusted development access is required.
- Treat imported worlds, exports, model output, Markdown, HTML, and assets as untrusted input.

The current CSP uses `default-src 'none'` and `connect-src 'self'`. Browser connections remain same-origin; the server calls inference providers. Image sources allow self, data, blob, and explicitly configured `CSP_IMAGE_ALLOWED_ORIGINS`. An HSTS header does not create TLS, and CSP does not establish authentication.

Never place credentials in URLs, screenshots, logs, issue reports, image prompts, exports, or source control.

## What OpenRouter can link

Story requests to `https://openrouter.ai` carry an `x-session-id` header. It lets OpenRouter keep a campaign on the provider that has its prompt cached. It also lets OpenRouter link the turns of that campaign, and its Logs page groups them.

- The value is a SHA-256 hash of the owner and campaign IDs. It contains no name, title or story text, and Nexus does not log it.
- Each campaign has its own value.
- Other hosts never receive it, even when their profile uses the OpenRouter type.
- World generation, character tracking, Flesh out, scene character suggestions, embeddings and images do not send it. Neither does a continuity reviewer that has its own route.
