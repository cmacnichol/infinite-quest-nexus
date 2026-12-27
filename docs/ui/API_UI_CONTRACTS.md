# API contracts and behavior for pages

What a page can rely on, and what it must do, whatever it looks like. The exact fields are in `packages/contracts/src`, and the routes in `services/api/src`. When this page and the code disagree, the code is right.

## Identity

There is no login yet. The server treats every request as the one initial owner, and `GET /api/v1/session` answers with `authentication: "deferred"`. Never treat a user ID from the browser as an identity, and do not show it as a session. See [Identity and ownership](../concepts/identity-and-ownership.md).

## Requests and errors

Errors from `/api/v1` have this form (`apiErrorEnvelopeSchema`):

```json
{ "error": "name", "message": "text for people", "correlationId": "id", "code": "optional", "details": {}, "issues": [] }
```

- Show the message, and the correlation ID when there is one, so that a person can find the entry in the server log.
- `issues` lists fields that failed validation. Show them at their fields.
- Answers carry `Cache-Control: no-store`. Keep them in memory only.
- New calls go through a typed method in `packages/client-web`, which validates the answer.
- Text from a server answer or an imported file is shown as text, never as markup.

## Running work

| Work | How the page follows it |
| --- | --- |
| Turns | `GenerationRun`: event stream, then polling. See [Client boundary](./CLIENT_CORE_BOUNDARY.md#generation-workflow). |
| Pictures of a turn that is being written | Polls `GET /generation-jobs/:jobId/illustration-segments` every 2 seconds. A failed request is repeated without a message. After acceptance the page reads the campaign's segments at once. |
| Pictures of accepted turns | Polls the segments of the campaign, or `GET /image-jobs/:jobId`. |
| Chronicle jobs | Polls `GET /jobs/:jobId`. |
| World covers | Polls `GET /worlds/:worldId/cover-job`. |
| Imports | Polls `GET /imports/progress`. Progress is stored in PostgreSQL. |
| AI authoring | Reads its durable job under `/authoring/jobs`, also after a reload. |

After a reload the page finds running work again. Apart from the short picture checks above, a page that can no longer check on work says so.

### Statuses

- **Turn:** `queued`, `replacement_queued`, `assessing`, `generating`, `validating`, `committing`, `completed`, `recoverable`, `failed`, `cancelled`, `discarded`.
- **Picture:** `queued`, `generating`, `provider_pending`, `downloading`, `completed`, `recoverable`, `failed`, `cancelled`, `expired`.
- **Set of pictures for a turn:** `provisional`, `queued`, `refining`, `generating`, `completed`, `partial`, `failed`, `superseded`, `orphaned`.
- **Chronicle:** `queued`, `running`, `completed`, `failed`.
- **AI authoring:** `queued`, `running`, `awaiting_review`, `recoverable`, `failed`, `cancel_requested`, `cancelled`, `applied`, `expired`.
- **Provider health:** `unknown`, `healthy`, `degraded`, `unavailable`. This describes a connection, not a result, so do not mix it with job statuses.

`recoverable` is not a failure. It asks the person to decide. `partial` is not `completed`: say that some pictures are missing.

## Turns

- A campaign has one running turn at a time. A second request gets status 409 with the code `active_generation_exists` and the running job in `details.pendingGeneration`. Follow that job and do not send the turn again.
- A turn is either `append` or `replace_latest`. A replacement names the turn it replaces. The page shows that this is a replacement, and that the accepted turn stays until the new one is accepted.
- When a turn is finished but its result cannot be read, keep the text on the page and read the result again with `fetchResult()`. Do not start a new turn.
- A recoverable or failed turn shows the reason in plain words, and offers to try again or to discard. Discarding never removes an accepted turn.
- Cancelling stops the job on the server. Leaving the page does not.
- Public failure fields hold only safe text. Provider answers and raw output never reach the page.
- `POST /generation-jobs/:jobId/review-decision` answers a turn that waits for a review decision.

### Opening a campaign

`GET /campaigns/:campaignId/sync-status` returns the running turn (`pendingGeneration`), a recent one that needs attention or has finished (`generationRecovery`), and the turns.

1. A running turn comes first, then `generationRecovery`, and only then the submission stored in the browser. The stored one never starts a turn by itself.
2. `turnWindowMode: "unchanged"` keeps the turns that are loaded for the same campaign. `"replace"` replaces them all at once.
3. Older turns come from `GET /campaigns/:campaignId/turns?before=<cursor>`. The cursor and the sync token are opaque.

## Pictures

- Pictures never decide whether a turn is accepted.
- A passage has at most two pictures.
- A picture job can be tried again but not discarded. Removing the picture of the passage is the way to give up on it.
- The older routes for one picture per turn (`/turns/:turnId/illustrations` and `/turns/:turnId/illustration-asset`) are not used by the pages.

## Worlds

- A world has one draft and numbered published versions. A page shows which of them it displays. Version numbers are never used again, also after deletion.
- Saving a draft sends its revision. On a conflict, keep what the person typed.
- When a world or a version cannot be deleted, show what holds it, as listed in `blockers` in the error details, and not only that it failed.
- Several edited characters can become one draft revision. Putting a character into the draft on the page does not save the draft.
- An import that was done before returns 200, a new one 201. Say which it was. After the imported world, version or campaign is deleted, the same file counts as new again.

### Preview of an Infinite Worlds file

`POST /api/v1/imports/infinite-worlds/preview` returns these optional fields for a valid world JSON. A page must also work without them.

| Field | Meaning |
|---|---|
| `characters[].completeness` | `level` is `complete`, `needs_expansion`, or `name_only`. `missing` lists the empty sections: `background`, `personality`, `motivation`, `appearance`. |
| `source.original` | How much of the file is stored with the world: `whole`, `unused_parts`, or `none`. |
| `source.kept` | Labels of the parts that stories do not use. With `none`, these parts are lost. |
| `source.unknown` | Names of fields that the importer does not recognise. |

`warnings` holds complete sentences for the user.

## Providers

- `apiKey` can only be written. The server returns `hasApiKey`, and hides values in `configuration` that look like credentials.
- For text, `maxOutputTokens + 512` must be less than `contextWindowTokens`. Checking it on the page is a help. The server decides.
- Before a costly action, say which provider or model is used.

## Actions that need care

- An operation with a preview, such as an import, a transfer to another world or the creation of missing pictures, shows the preview first. Preview and confirmation are never the same click.
- Text or characters made by AI are shown for review and saved only by an explicit action.
- Deleting, publishing, rewinding and other steps that cannot be undone say what happens and ask first.
- Unsent and unsaved text survives an error, a reload and a lost connection.

## Words

Use the terms of [`CONTEXT.md`](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/CONTEXT.md) in the interface and do not invent others for the same thing.
