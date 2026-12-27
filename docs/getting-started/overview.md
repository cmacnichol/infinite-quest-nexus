# Get to know Infinite Quest Nexus

Infinite Quest Nexus preserves story worlds and campaigns outside the browser and outside any model context window. The application is **Infinite Quest Nexus**. The story experience in it is **Infinite Quest**.

## The basic workflow

1. Add a story text provider under **Settings → Providers**.
2. Create or import a world under **Worlds**.
3. Add at least one character that a campaign can start as.
4. Publish a version of the world.
5. Select **New campaign**, enter a title and choose the player character. The other settings start with defaults.
6. Select **Create and start**, then **Begin Story**.

## Find your way

| Page | What it is for |
| --- | --- |
| **Home** | Continue the story you read last, open another recent campaign, or start a new one |
| **Story** | Choose a campaign to read and play |
| **Campaigns** | Find a campaign and change its settings, characters, state and pictures |
| **Worlds** | Create, edit and publish worlds |
| **Settings** | Providers, prompts, import and export, and settings for the whole installation |

The **Profile** menu holds your own preferences, such as the theme and the reading appearance.

## Core records

| Record | Meaning |
| --- | --- |
| World | A reusable authored project with one editable draft |
| World version | An immutable numbered snapshot published from a draft |
| Campaign | A mutable story instance pinned to one world version |
| Turn | An accepted player action and narration that becomes append-only history |
| Campaign state | Current authoritative facts and trackers produced by accepted turns |
| Chronicle | Campaign-scoped summaries and searchable memories derived from accepted history |

Editing a world draft never changes an existing campaign. Moving a campaign to a newer world version is an explicit management action.

## Provider roles

| Role | Purpose | Required? |
| --- | --- | --- |
| Story text | Generates narration and choices | Required to generate new turns |
| Auxiliary model | Does supporting work, such as completing a character, so that the story model does not have to | Optional |
| Chronicle embeddings | Adds semantic retrieval to lexical Chronicle search | Optional |
| Illustrations | Generates artwork after an accepted turn | Optional |

Each role has its own profile, endpoint, credentials, model inventory, default, health, and retry behavior. An embedding or illustration failure does not prevent text generation.

## Where data lives

PostgreSQL is authoritative for users, worlds, immutable versions, campaigns, accepted turns, and campaign state. Chronicle summaries and embeddings can be rebuilt from accepted data. Generated image assets live in the configured asset store and are referenced by database records.

During the current pre-authentication phase, the server assigns content to its database-backed initial owner. This is a trusted-network migration bridge, not interactive authentication.

## Continue

- [Start the local application](./quick-start.md)
- [Create your first world](./first-world.md)
- [Create your first campaign](./first-campaign.md)
- [Generate your first story turn](./first-story-turn.md)
