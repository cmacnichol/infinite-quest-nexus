![AI Assisted](https://img.shields.io/badge/AI-Assisted-blueviolet)

# Infinite Quest Nexus

[![CI](https://github.com/cmacnichol/infinite-quest-nexus/actions/workflows/ci.yml/badge.svg)](https://github.com/cmacnichol/infinite-quest-nexus/actions/workflows/ci.yml)
[![Documentation](https://github.com/cmacnichol/infinite-quest-nexus/actions/workflows/docs.yml/badge.svg)](https://github.com/cmacnichol/infinite-quest-nexus/actions/workflows/docs.yml)

Infinite Quest Nexus is a self-hosted platform for creating reusable, versioned story worlds and running persistent AI-assisted campaigns. PostgreSQL preserves worlds, immutable world versions, campaigns, accepted turns, state, and Chronicle memory independently of a browser session or model context window.

The player-facing experience is **Infinite Quest**. The management platform is **Infinite Quest Nexus**, organized around World Library, Campaigns, Chronicle, and Story Engine.

## Current status

The repository contains a production-shaped pre-authentication deployment for a trusted network. It includes:

- A Home page that continues your last story, starts a new campaign, and shows totals for your library
- A database-backed World Library and campaign manager
- The Infinite Quest player experience
- Durable, validated Story Engine jobs and recovery
- Campaign-scoped Chronicle memory and optional embeddings
- Campaign memory levels, defaulting to Max, with an optional continuity review and bounded conflict repair
- Independent text, embedding, and illustration provider profiles
- OpenRouter image-model discovery with image-unit pricing, campaign text-versus-image cost totals, and durable world-cover generation
- A two-container local Compose deployment
- Separate API and worker roles for Docker Swarm

See the [current capabilities](docs/reference/capabilities.md) for the complete implemented feature set. The [changelog](CHANGELOG.md) lists what changes between versions, and the [upgrade notes](docs/operations/upgrades.md) say how to update.

## Start locally

Requirements:

- Docker Desktop with Linux containers and the Compose plugin
- At least 2 GB of available memory
- A reachable compatible text provider when you are ready to generate a story

Create the local configuration file and replace the example values:

```powershell
Copy-Item .env.example .env
notepad .env
```

Set a database password. If your model server runs on this computer, also set `PROVIDER_NETWORK_ALLOWLIST=host.docker.internal`. The [quick start](docs/getting-started/quick-start.md) goes through every step to the first story turn. Docker Compose generates and persists a local credential-encryption key on its first start. You may set `CREDENTIAL_ENCRYPTION_KEY` explicitly when restoring an existing local deployment; keep that key backed up because changing or losing it makes saved provider credentials unreadable.

To run a released version without building it, from `1.0.0-rc.1`, use [the published image](docs/installation/published-image.md) instead.

Start the application and PostgreSQL:

```powershell
docker compose up --build
```

Open:

- Infinite Quest Nexus: `http://localhost:8080/`
- Readiness check: `http://localhost:8080/health/ready`
- Application metadata: `http://localhost:8080/api/v1/meta`

Nexus has no login, so only the computer that runs it can open it. Before you open it to other devices, read [Network access](docs/installation/network-access.md#open-nexus-to-other-devices).

The start address forwards to Home at `/app/`.

The navigation bar leads to **Home**, **Story**, **Campaigns**, **Worlds**, and **Settings**. Import and System Archive are under **Settings → Import and export**. In a story, **Campaign Tools** exports it as Markdown or HTML, or prints it with its illustrations. Published container images show their release version, source commit, and build time under **Campaign Tools → About**. World versions, database migrations, export formats, and prompt protocols retain their own independent version numbers.

The first startup creates the database schema and credential-free initial owner. Add a story text provider under **Settings → Providers**, create or import a world under **Worlds**, and publish a version. Then select **New campaign**, and **Begin Story** when the story opens. Home continues it later. Add an image provider when you want illustrations or generated world covers.

Upgrading through migration `0096` enables **Max** memory for every existing campaign. New campaigns, branches and imports also start at Max. Choose Off, Standard, Enhanced or Max under **Memory level** on the campaign's **Story** page. Changes apply to newly queued turns; accepted history and already queued jobs retain their existing behavior. With Max, **Check continuity before a turn is accepted** adds review and repair requests and can pause a turn for your decision. It is off in new campaigns. See [campaign memory settings](docs/nexus-guide/campaigns/configure.md#choose-a-memory-level) and the [upgrade and rollback runbook](docs/runbooks/story-memory-rollout.md), including custom-prompt acknowledgement and explicit operator overrides.

Stop the containers while preserving the database and generated assets:

```powershell
docker compose down
```

> [!WARNING]
> `docker compose down --volumes` permanently removes the local PostgreSQL, generated asset, archive, and encryption-key volumes. Preserve a verified Recovery Set, including the original encryption key, before resetting.

## Documentation

The [published documentation](https://cmacnichol.github.io/infinite-quest-nexus/) is built with VitePress from the source under [`docs/`](docs/index.md). It includes:

- Getting Started and player guides
- World Library, Campaigns, Chronicle, and provider workflows
- Installation and operational procedures
- Architecture concepts and accepted decision records
- Documentation contribution rules

Run the documentation site locally:

```powershell
pnpm install --frozen-lockfile
pnpm --filter @infinite-quest/docs dev
```

Maintainers can follow the [GitHub Pages publishing guide](docs/contributing/github-pages.md) to enable, verify, or troubleshoot documentation deployment.

## Development

Source-level development requires Node.js 22.19 or newer and the pnpm version declared in `package.json`. A pnpm from `npm install --global pnpm` switches to that version by itself.

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

For work on the web interface, keep Fastify running on port 8080 with
`pnpm dev`, then run `pnpm dev:web` in a second terminal. Vite serves the local
UI and proxies `/api`, `/health`, and the required application asset paths to
Fastify, preserving same-origin browser behavior.

With Docker running, `pnpm test:local` runs the same tests as `pnpm test` in Linux containers, several files at a time. It is much faster, especially on Windows. See [the fast local run](docs/workflows/testing.md#the-fast-local-run).

Integration tests automatically provision a dedicated local PostgreSQL 18/pgvector container through Docker Engine. The generated test-only credentials remain in the ignored `.env.test.local` file. See [the integration test database guide](docs/contributing/integration-test-database.md) for the local endpoint, inspection command, and targeted reset procedure. The application and documentation have separate CI build checks.

When this checkout contains nested worktrees, use `pnpm test:unit --exclude '**/.worktrees/**' --exclude '**/.codex/**' --exclude '**/.claude/**'` for the root unit suite, then `pnpm test:integration` for isolated database coverage. The unmodified unit script can discover tests in other worktrees. See [Testing](docs/workflows/testing.md#running-tests).

The active code is organized under:

```text
apps/web-next/        web interface
services/api/         HTTP API and management services
services/worker/      durable Story Engine and Chronicle work
packages/contracts/   shared validated payloads
packages/domain/      world and campaign rules
packages/story-engine prompt, provider, mechanics, and memory logic
database/migrations/  ordered PostgreSQL migrations
deploy/compose/       Compose example for the published image
deploy/swarm/         replicated deployment manifest
docs/                 guides, concepts, operations, and ADRs
```

The root `index.html` is retained only as an unshipped historical reference. It is not copied into the application image, served by the API, or kept in parity with the active application.

## Security

Interactive authentication and OIDC are not implemented yet. The server resolves requests to the database-backed `initial-owner`; browser-supplied identity values are not authorization. Restrict the web/API surface and provider endpoints to the intended trusted network.

Keep these values separate and out of source control:

- Database credentials
- Credential-encryption key
- Text-provider credentials
- Embedding-provider credentials
- Image-provider credentials
- Private campaign exports and database backups

To report a vulnerability, follow the [security policy](SECURITY.md). Please do not open a public issue for it.

Provider profiles, imported content, rendered model output, and generated Markdown or HTML are untrusted input. See the documentation security and operations sections before exposing or operating a deployment.

## Contributing

Bug reports and ideas are welcome. Please open an issue before you write code. See the [contributing guide](CONTRIBUTING.md).

## AI-assisted development

This project is developed with AI assistance. All changes remain subject to repository review, automated tests, architecture rules, and human approval.

## Licence

Infinite Quest Nexus is free software under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). You may use, change, and share it. If you offer a changed version to other people, also over a network, you must offer them its source code under the same licence.

The licence covers the program. It makes no claim on the worlds and stories that you create with it.

The packages, fonts, and icons that ship with Nexus keep their own licences:

- Server packages keep their licence information in `/app/node_modules` in the image. The image library libvips is under the LGPL.
- Libraries inside the web files are listed in `THIRD-PARTY-LICENSES.md` in both web folders of the image.
- The fonts Chakra Petch, Geologica, and Literata are under the [SIL Open Font License](apps/web-next/public/fonts/OFL.txt).
- Web Awesome is under the MIT licence. Its Font Awesome Free icons are under CC BY 4.0.
