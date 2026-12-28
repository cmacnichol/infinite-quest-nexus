# Changelog

What people who use or run Infinite Quest Nexus notice. Read the [upgrade notes](docs/operations/upgrades.md) before you update an installation.

## 1.0.0-rc.1 (not released yet)

The first release candidate. It covers everything since 0.1.0, the version of July 2026, which was never released as such.

### One new interface

- Nexus now opens at `/app/`. Home continues your last story, starts a campaign and shows totals for your library.
- Worlds, campaigns, the story reader and every setting are in this one interface. Old links lead to the matching page.
- The previous interface stays at `/old/` as a way back. It will be removed in a later version.
- The story reader has reading sliders and a Reading panel. Each new turn gets a page of its own, and pictures sit beside their passage on wide screens.

### Worlds and campaigns

- World Library with editable drafts, numbered immutable versions, forks, archive and portable export and import.
- AI-assisted worlds and characters that you review before they are saved, also from your own stories and chapters.
- Imports from Infinite Worlds (JSON and TXT) and from story files.
- Per campaign: turn style, response length per turn, memory level, rewind, branch and a move to a newer version of the world.
- Campaign export and import as a ZIP file with pictures.

### Story memory and characters

- Chronicle memory: accepted turns and facts are searched and added to each request, with optional semantic search and an optional continuity check.
- A cast list per campaign. Nexus tracks characters as the story goes on and asks you to review what is unclear.
- Nexus follows what characters wear and uses it in pictures. It still misses some changes.
- You can choose the point of view, also another character in a Storyteller campaign.

### Pictures

- Illustrations for passages and whole turns, world covers and character portraits, from a provider that is separate from the story model.
- A library to browse and reuse pictures, art style settings, editable picture prompts and, per campaign, portraits as reference photos.

### Models and providers

- LM Studio, OpenRouter (also presets), OpenAI, Manifest and OpenAI-compatible servers for text. Sogni, OpenRouter and OpenAI-compatible servers for pictures.
- Anthropic is experimental and not implemented yet.
- An optional auxiliary model can do supporting work, so that the story model writes only the story.
- Verified structured output, cost tracking, and prompt cache reuse per turn.
- New text profiles start with **Legacy JSON**, which works on a default installation.

### Failed turns

- A failed turn says in plain language why it failed and what to do next.
- Retry sends a new request. A turn that was reported as failed is not sent later by itself.

### Running Nexus

- Compose publishes Nexus on this computer only, unless you choose otherwise.
- Nexus calls a private provider address only when you list it.
- Installation Settings in the application, with a restart from the same page.
- System Archive, a documented recovery set and an automated Restore Drill. Restored pictures load again.
- A guide to move from Compose to a Swarm.
- Compose and Swarm examples that run the published image, without a copy of the repository.
- The published image is started and checked before it is published.

### Licence and security

- Nexus is free software under the GNU Affero General Public License 3.0 (`AGPL-3.0-only`).
- Packages with known high or critical vulnerabilities were updated, and CI rejects new ones.

### Known limits

- **No login.** Everyone who can reach Nexus can read, change and delete everything. See [Network access](docs/installation/network-access.md).
- **No age check for pictures.** Nexus does not look at ages or content before it asks for a picture. Only your picture provider can block a picture that combines nudity with somebody who may be under 18, and a server that you run yourself may have no filter.
- Portraits of characters without recorded clothes can show bare shoulders or a bare chest. A change for this waits for 1.0.0.
- Anthropic was never tried with a real account.
- The quick start was tried with Docker Desktop. It was not tried on Linux.
- The arm64 image is built, but was not started and tested.
- In a Swarm, storage that is shared between several nodes was not tested.
