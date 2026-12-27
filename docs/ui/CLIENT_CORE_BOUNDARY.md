# Client boundary

The pages can be replaced without rewriting how the application works. That holds only while rules about worlds, campaigns and turns stay out of the page code. [ADR 0028](../architecture/0028-modular-client-and-application-boundaries.md) is the decision behind this page.

## Where code belongs

```text
apps/web-next  ->  packages/client-web  ->  packages/client-core  ->  packages/contracts
```

| Place | Holds | Must not hold |
| --- | --- | --- |
| `apps/web-next` | Pages, routes, styles, focus, scrolling, user input | Job status changes, retry rules, meaning of errors, validation of server answers |
| `packages/client-web` | HTTP client, event stream and polling, browser storage, clock, timers, visibility, IDs | User interface frameworks, changes to the rendered page |
| `packages/client-core` | Workflows and state changes in plain TypeScript, such as the generation workflow, the campaign store and the meaning of failures | The page, Node, frameworks, network, storage, clocks, timers, random IDs |
| `packages/contracts` | Schemas and types shared with the server | |

A condition in page code may only be about presentation. A condition about what is true of a world, a campaign or a turn belongs in a package.

`scripts/check-client-boundaries.mjs` enforces the imports and platform use of the packages. It runs with `pnpm check:repository`. Nothing checks the rules for `apps/web-next`, and some page files still hold logic that belongs in a package. Move it when you work on such a page.

## Generation workflow

The page starts, resumes and watches a turn through `GenerationWorkflow` and `GenerationRun` in `packages/client-core/src/generation`. It never opens the event stream, polls the job or reads the raw answer itself.

- The run reports `status`, `narration`, `degraded`, `detached`, `result_unavailable` and `settled` events. Unfinished story text comes only from `narration` events.
- The event stream comes first. When it is lost, cannot be used, or sends something invalid, the run reports `degraded` and polls instead.
- A recoverable turn is tried again by itself once, after the first attempt, unless it waits for a review decision.
- Leaving the page or aborting the watch ends in `detached`. The job goes on on the server. Cancelling is a separate command to the server.
- `resume` finds the turn the server has. It never sends one.

There is no such workflow for pictures, Chronicle jobs or world covers. Their pages poll.

## Campaign store

`createCampaignStore()` gives pages a read-only view of one campaign. It accepts data only after validation, and refuses data of another campaign. It keeps a limited window of accepted turns. When a finished turn lies outside the window, the store asks for a new sync instead of guessing.

The browser never holds the authoritative state. PostgreSQL does.

## Tests

- Test logic in the packages, without a page.
- Test pages by what they render and do, not by searching their source text.
- A new interface should need no change to `client-core`, except where the application itself gains a function.
