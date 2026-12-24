# Illustration pipeline

Illustrations use an independent provider boundary. The implementation supports both accepted-turn jobs and provisional segmented jobs while narration is streaming. Image failure does not determine whether a story turn is accepted.

## Accepted-turn path

The following diagram describes jobs created from an accepted turn.

```mermaid
sequenceDiagram
  participant W as Story worker
  participant DB as PostgreSQL
  participant I as Image worker
  participant P as Image endpoint
  W->>DB: Commit accepted turn and fiction-only image prompt
  DB-->>I: Claim optional image child job
  I->>P: Send sanitized prompt with image-role credentials
  alt Valid raster response or completed asynchronous job
    P-->>I: Base64 raster or temporary artifact reference
    I->>I: Download and validate PNG, JPEG, or WebP
    I->>DB: Store asset reference and success
  else Failure or incompatible output
    P-->>I: Error or rejected output
    I->>DB: Record retryable or failed image status
  end
  Note over DB: Story acceptance never changes
```

The image role has its own endpoint, key, model inventory, defaults, health, attempts, and campaign settings. It does not inherit the story text profile.

World-cover generation uses the same durable worker path with a different target: an editable world rather than an accepted turn. It always resolves the default image provider and model, stores the completed asset on the world, and never creates a campaign or changes campaign cost totals.

The required boundary is fiction-only input: rolls, private reasoning, hidden trackers, raw responses, and text-provider credentials must not enter the image prompt. The provisional path below begins before final-turn validation, so segment sanitization must not be described as proof of accepted narration.

Generated files are content-addressed and independently retryable. Sogni remote job IDs, generation revisions, deadlines, and polling state are durable so another worker can resume safely without intentionally duplicating an accepted remote workflow. Provider artifacts are downloaded under bounded network and size controls, then validated by raster signature as PNG, JPEG, or WebP; SVG and payloads masquerading as images are rejected.

## Provisional streaming path and open contract conflict

When streaming segmentation is active, the Story worker extracts partial narration, strips mechanics from the image-prompt excerpt, and creates a provisional illustration set and segments scoped to the generation job. Direct mode uses the library or queues an image job, as the campaign's picture source says; AI-refined mode queues prompt refinement. These jobs can run before the final story turn is validated and committed.

A passage that no image provider can draw is marked as failed, also when its prompt was already written. The rest of the turn goes on.

A prompt request costs money, so the worker asks only when the answer can be used:

- While a generation is paused, for example because it waits for a retry, the prompt jobs and library searches of its passages wait too. They go on with the generation or with the accepted turn.
- When a generation fails or is discarded, its unfinished prompt, library, and image jobs are cancelled and its set is taken out of use. A later try starts a new set. A turn that is accepted without a set gets one from the accepted narration.
- When illustrations are switched off, a waiting prompt job ends without a request.
- The worker keeps its lease during a slow request. An answer that arrives after the turn was accepted is used for that turn.

**The reader shows these pictures before the turn is accepted.** `GET /api/v1/generation-jobs/:jobId/illustration-segments` lists the passages of a generation with their pictures. `turnId` is null until acceptance, and the ids stay the same afterwards. A set that was taken out of use is not listed. The Story page asks every two seconds while the turn is written and puts each picture beside its passage. The finished turn takes over what is there, so a picture does not go away and come back.

On acceptance, promotion compares each streamed segment with the accepted narration. If every segment is a slice of the accepted text, promotion attaches the provisional set, segments, and jobs to the accepted turn. Segments that differ only in whitespace take the accepted offsets. If any segment is not accepted text, for example after a scene-coverage rewrite or a retried attempt, promotion supersedes the whole provisional set. It cancels the set's unfinished image, refinement, and library-matching jobs, and builds a new set from the accepted narration. Rejected narration is therefore never attached to a turn. Images that already finished for the superseded set stay in the asset library only.

A streamed image job that finishes after its turn was accepted still publishes, because promotion has bound it to that turn. Jobs of a cancelled or failed generation are never bound and stay fenced. On terminal generation failure, the worker attempts to orphan the provisional set; cleanup failure does not replace the generation result. This lifecycle cannot undo a provider request already submitted, so a superseded or orphaned set may still have incurred image cost.

[ADR 0025](../architecture/0025-streaming-illustration-pipeline.md) records this implementation. Its pre-commit dispatch conflicts with the repository requirement to dispatch illustrations only after narration and the fiction-only prompt pass validation. That contract remains unresolved: this description records current behavior, does not authorize weakening validation, and does not certify that provisional excerpts will pass final-turn validation.

## People in a passage

Each passage stores a cast list in `turn_illustration_segments.illustration_cast`: the character who leads the turn, everyone the passage names, and people from just before it, up to eight. The names come from the campaign cast, with aliases. Each look is the one at that point of the story, with the current clothing and condition. A streamed passage uses the cast as it was before the turn.

- **With a text model,** the [Auxiliary model](../nexus-guide/providers/auxiliary.md) of the campaign or else its story model gets the list and answers with ids such as `[C1]` and with the people that can be seen. Nexus writes in the looks, with the gender and the lasting features that the model left out. "You" and "I" become the leader. Ids that are not on the list become "another person".
- **Without one,** the direct prompt lists the leader and the people that the passage names.

The list does not change afterwards. Retries, the fallback after a failed prompt, and pictures made again from the same text use the same people. **Write the description again** in the story reader is the exception: it reads the campaign's people, instructions and art style as they are now, and returns the text for the player to check. It stores nothing with the passage, and it is available only for the latest turn. The request for the picture then says whom the new text shows, so that their portraits can go along. If the cast cannot be read, the column stays null and the leader's visual reference is added to the prompt, as for passages from before migration `0167`. [ADR 0057](../architecture/0057-illustration-cast-list.md) records the decision.

**Portraits.** A campaign can send the portraits of these people with the request, so that they look the same in every picture. The setting starts off. The job stores up to four people and their portraits in `image_jobs.reference_photos` when it is queued, so a retry sends the same ones. The worker reduces each portrait, removes its metadata, and adds the words that connect it to a person in the prompt. When the model takes no pictures or the provider refuses them, the request goes without them and the outcome is stored with the job. [ADR 0058](../architecture/0058-illustration-reference-photos.md) records the rules.

A finished prompt has the art style first, then the scene. Exclusions travel apart from it; see [Style and exclusions](../nexus-guide/providers/images.md#style-and-exclusions).

## Library matching

Library-first campaigns score eligible library assets before requesting a new image (algorithm `library-match-v2`). Both the query prompt and each asset's stored prompt are reduced to scene words: the art style, the character reference and the looks of the people in the query are removed, and so is wording shared by the campaign's illustration templates. Without that step, every illustration would share most of its words. Same-campaign and same-world provenance only add to a score in proportion to scene overlap, so provenance alone cannot clear a threshold. Generated assets that record no entities use their source turn's Chronicle entities, so a candidate from a scene with different characters is penalized. The database pre-rank matches any shared scene word, so a strong older match is not lost behind the newest hundred assets.

The repetition window counts reuse by turn number. A streamed segment is matched before its turn exists, so it uses the turn number its generation will produce. Earlier segments of the same turn also count as recent uses. Promotion records the accepted turn on streamed matches.

Related decisions: [ADR 0008](../architecture/0008-independent-illustration-pipeline.md) and [ADR 0025](../architecture/0025-streaming-illustration-pipeline.md).
