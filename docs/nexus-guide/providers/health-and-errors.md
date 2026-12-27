# Diagnose provider health and errors

## Check the profile

Open **Settings → Providers**. The cards for **Story text**, **Illustrations** and **Chronicle embeddings** show the health, the model inventory and structured output. **Check model inventory** asks the provider again. To check a profile, select **Edit** beside it:

- Confirm **Profile enabled** is selected.
- Confirm the role matches the intended story text, embedding, or image use.
- Confirm the base URL is reachable from the application or worker container, not merely from the host browser. The model picker says [why it was not reached](./model-discovery.md#why-the-model-list-is-unavailable).
- Confirm the selected model is available at that endpoint.
- Confirm the role-specific API key has not been revoked.
- Review **Request timeout (minutes)** for slow local models. For a streamed story request it limits how long nothing may arrive; for other requests it limits the whole request. See [Request timeout](text.md#request-timeout).

For Sogni, the request timeout applies separately to workflow submission and polling calls, while the generation deadline bounds the complete asynchronous workflow. A successful inventory request, submission, or poll marks the profile healthy. Repeated failures move it through degraded to unavailable; that health summary does not replace the durable status and error recorded on each image job.

## Saved provider identity mismatch

If Story reports that the saved provider identity no longer matches a job, check the provider settings, select **Discard this attempt**, then start the turn again. The same holds for every failure that a setting causes: an attempt keeps the settings it began with, so only a new one uses the corrected ones. The panel then offers no **Try again**, names the setting and links to it. Discarding an attempt leaves accepted turns unchanged.

## Manifest gateway errors

Manifest can return an error in an assistant message even when HTTP reports success. Nexus checks the opening code before showing the answer, including when a stream splits the code across chunks. The model picker and Story recovery show recognized codes with a local explanation. Keep the harness key and request text private.

| Gateway code | What to check |
| --- | --- |
| `M001`–`M005`, `manifest_auth` | Check the profile's harness key and its expiration. For `M100` or `M102`, reconnect the upstream account in Manifest. |
| `M200`, `M204`, `PLAN_LIMIT_REQUESTS` | Check the harness token or spending cap for `M200` and the Cloud subscription for `M204`. Resolve the limit before retrying. |
| `M201`, `M202`, `M203` | HTTP 429. Slow down for `M201` (200 requests per minute) or `M202` (500 per minute per IP). For `M203`, let active requests finish. Authoring follows its usual bounded retry policy. For failed Story jobs, wait and select **Try again**. |
| `M302` | Refresh the model list using the same harness key. Select a listed ID or enable the model in Manifest. |
| `fallback_exhausted` | The primary and all backups failed. Check the tier's routes and upstream health. The gateway can keep the primary status and code. Nexus also checks the fallback exhaustion header. |
| `M101`, `M303`, `M500` | Check that the harness has a usable route, that the gateway can reach the selected provider and that the gateway is healthy. |

Manifest Cloud allows [10 requests in flight per workspace](https://manifest.build/llm-gateway/docs/errors/M203) across all harnesses. A stream occupies one slot until it ends. Start with one or two simultaneous requests and leave room for other clients. **Text provider capacity**, under **Settings → Performance and Requests**, controls shared slots. A profile's **Character tracking requests at once** setting uses a separate pool when configured, so count those requests too. Self-hosted gateways can change `MANIFEST_CONCURRENCY_MAX` per replica.

See the [Manifest error reference](https://manifest.build/llm-gateway/docs/errors) for additional codes.

## Interpret isolation

- Text failure can fail or make a story generation recoverable.
- Embedding failure degrades Chronicle to lexical retrieval.
- Image failure leaves the accepted story complete and can be retried independently.

Safe diagnostics can include provider type, endpoint origin, model, phase, timeout, status class, correlation ID, and job ID. They must exclude credentials, prompt bodies, private reasoning, and unnecessary story content.

Sogni authentication failures, invalid requests, unsupported filter or output settings, and rejected artifacts are deterministic and require configuration changes. Rate limits, provider conflicts, request timeouts, and provider outages may be retried. When Sogni returns `Retry-After`, Nexus uses it within bounded retry limits.

Docker Desktop may reach a host LM Studio endpoint through `host.docker.internal`. Swarm workers require stable private-network DNS reachable from every eligible node.

Story failures can show a confirmed platform or upstream limiter and a provider-suggested retry time. Unknown metadata identifies neither limiter. The suggested wait is advisory; Retry remains an explicit action and an elapsed wait does not establish provider health. Failed Story presets do not automatically resend. The same safe guidance appears live and after reload. The story shows the cause and one next step; the attempt ID, the recorded failure code and the provider's HTTP status are under **Technical details**. Operators can correlate existing request IDs using the [provider failure diagnostics runbook](../../runbooks/provider-failure-diagnostics.md).
