# LM Studio Structured Output Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task by task. Checkboxes record implementation progress.

**Status** · Implemented in the worktree. Local verification results vary by schema and by turn completion.
**Goal** · Let a Nexus profile of type `lmstudio` use verified, operation-specific JSON Schemas for streamed and non-streamed text requests.
**Architecture** · Keep the LM Studio provider identity. Select OpenAI-compatible Chat Completions for prepared structured requests and use native LM Studio chat for the legacy path. Reuse the existing schema registry, admission, canonical request, and durable job contracts.
**Tech stack** · TypeScript, Zod, PostgreSQL, Vitest, Playwright, LM Studio HTTP APIs.

## Design and scope

The local model `orcarouter_qwen3.8-27b-uncensored` returned a conforming result for a minimal, non-streamed schema on `/v1/chat/completions`. That probe established basic support for this installation. The Nexus operation schemas and streaming still require verification. LM Studio documents request-scoped JSON Schema on [Chat Completions](https://lmstudio.ai/docs/developer/openai-compat/structured-output). Its [REST overview](https://lmstudio.ai/docs/developer/rest) distinguishes Chat Completions from stateful native chat.

Use the existing Chat Completions serializer and parser behind the LM Studio adapter. A generic OpenAI-compatible profile could reach the same endpoint, but would require a separate profile, verification evidence, and campaign reassignment. Replacing native chat for every request would discard its stateful continuation and change behavior for existing profiles. Keep native chat for Legacy JSON and select the compatible route only when the prepared contract requires it. Nexus assembles full context from its database for the compatible route. A native continuation ID never crosses routes.

“Full” covers every existing prepared text-contract operation that can use an LM Studio text profile, including story generation, assessment and continuity review where applicable, and direct or durable authoring operations already using the shared pipeline. The existing operation registries determine the exact closure. Provider roles for image and embeddings, new operation schemas, and global LM Studio presets are outside this plan.

## Global constraints

- Reuse the exact versioned Nexus schemas. Require verified schema blocks before dispatch when any required operation and delivery mode lacks current evidence. An admitted structured attempt never silently retries as legacy JSON.
- Use schema when verified selects structured output for a verified operation and the existing compatibility path otherwise. Legacy JSON uses native chat.
- Existing queued jobs retain their frozen settings and wire identity. Older records lacking a route discriminator keep their historical interpretation. Check recovery, retry, cancellation and idempotency before enabling structured dispatch.
- Keep endpoint policy, role and owner scoping, credential resolution, transport deadlines, payload limits and safe diagnostics on both routes. Protect raw prompts, provider bodies and credentials.
- Preserve narration validation and transactional turn acceptance. A malformed, refused, interrupted or rejected structured response cannot accept a turn.

## 1. Bind the transport to the prepared request

**Files** · `packages/story-engine/src/provider-request.ts`, `packages/story-engine/src/providers.ts`, `packages/contracts/src/generation-response-contract.ts`, `tests/unit/provider-response-contract-transport.test.ts`, `tests/unit/provider-transport-security.test.ts`.

- [ ] Add red tests for LM Studio with a prepared contract to assert POST to `/v1/chat/completions`, exact `response_format.json_schema`, full chat messages, no prior response ID, and identical serialized bytes for budgeting, hashing and dispatch. Cover stream and non-stream and roots with or without a trailing `/v1`.
- [ ] Use the existing canonical request and Chat Completions dispatcher. Carry the route through request preparation, measurement and transport target resolution. Preserve the LM Studio identity in contract binding, logs and authorization. Use the native serializer and dispatcher for legacy requests. Reject a prebuilt payload whose route disagrees with its prepared request.
- [ ] Scope continuation persistence and reuse to native chat. Ignore native continuation IDs on compatible dispatch and prevent compatible response IDs from seeding native chat. Cover route changes in both directions.
- [ ] Confirm HTTP failures, refusal, truncated or malformed streams, schema rejection and cancellation preserve safe diagnostics and never trigger a legacy retry for an admitted structured attempt. Run the two targeted Vitest files.

## 2. Verify the local model against Nexus schemas

**Files** · `packages/application/src/providers/response-format.ts`, `services/runtime/src/provider-schema-verification.ts`, `services/runtime/src/provider-response-format-capabilities.ts`, `services/runtime/src/provider-credential-transport-adapter.ts`, `scripts/probe-structured-output.ts`, `tests/unit/provider-response-format.test.ts`.

- [ ] Add tests for LM Studio evidence accepted only for the matching compatible route, endpoint, model, schema hash, operation, delivery mode and current verification lifetime. Test wrong mode, same model on another endpoint, expired evidence, and changed adapter protocol.
- [ ] Extend the existing evidence registry and probe to recognize LM Studio as an explicit provider type and use its compatible transport. Standard LM Studio model inventory may omit schema advertising. Treat that as unknown before probing and allow affirmative exact-schema probe evidence for the LM Studio route. Preserve explicit negative evidence and existing gates for other providers.
- [ ] Probe the actual versioned Nexus schemas with synthetic content. Check streaming completion and final payload validation. Record evidence only for combinations that passed. Use the existing operator-reviewed `TEXT_SCHEMA_VERIFICATION_FILE` workflow and document expiration and re-probing. Exercise the probe offline in tests before running against an opt-in local endpoint.

## 3. Apply policy through generation and authoring

**Files** · `services/runtime/src/generation-api-composition.ts`, `services/runtime/src/generation-response-contract.ts`, `services/runtime/src/generation-worker-composition.ts`, `services/runtime/src/authoring-text-execution-preparation.ts`, `services/api/src/generation-application-adapter.ts`, `packages/database/src/generation-repository.ts` where needed, and the existing generation response-contract and direct/durable authoring test suites.

- [ ] Add a failing regression for the observed case. A healthy LM Studio profile with Required and missing exact evidence returns a specific schema-capability error before queueing. A profile genuinely changed while preparing retains the existing conflict. Cover enforce-mode continuity review and the streaming operation closure.
- [ ] Replace provider-type casts and exclusions in admission, worker resolution and authoring with explicit support for the verified LM Studio compatible route. Bind the route to frozen operation contracts and payload preparation. Preserve historical job decoding. Check whether persisted contract changes require a forward migration and follow the deployment runbook if they do.
- [ ] Run the existing response-contract preflight, persistence, operation matrix, and direct/durable authoring unit suites. Run the isolated PostgreSQL response-contract workflow, operation and failure suites. Prove admission, one accepted turn for a successful retry, and zero accepted turns for a failed or incomplete response.

## 4. Expose capability and verify the rollout

**Files** · `apps/web-next/src/settings/provider-editor.html`, `apps/web-next/src/settings/provider-editor.js`, `packages/client-core/src/providers/story-response-format-capability.ts`, and `docs/installation/provider-configuration.md`. Trace the alternate Settings entry point and update it if it bypasses the same controls.

- [ ] Reproduce the provider editor paths in a rendered browser. Make the LM Studio text policy and verification status discoverable in both supported Settings entry points. Show why Required is blocked and how to verify the chosen route. A profile save must never create verification evidence.
- [ ] Add a browser regression for policy visibility, round-trip save and a blocked Required submission with actionable text. Verify the served interaction and capture screenshots.
- [ ] Run `pnpm check`, focused unit tests, the affected PostgreSQL integration suites, and targeted Playwright coverage. Run `git diff --check` and review the complete diff.
- [ ] Use a disposable world and campaign and an explicitly configured LM Studio endpoint. Verify streamed story generation plus a non-streamed operation with current evidence, missing evidence before dispatch, and Legacy JSON using native chat. Record exact model, schema versions and operation results. Keep the existing local profile and campaign data out of the smoke test.

## Rollback

Use Legacy JSON for future LM Studio jobs when the compatible transport or verification becomes unavailable. Keep the endpoint and model settings. Assess any already-queued structured jobs against their frozen route and evidence before retrying. Restore the previous deployment only after those jobs are drained or explicitly resolved and after checking persisted-format compatibility.

## Findings during implementation

- Migration [0141](https://github.com/cmacnichol/infinite-quest-nexus/blob/main/database/migrations/0141_lmstudio_structured_output.sql) widens the PostgreSQL verification and illustration-text snapshot validators for LM Studio. It preserves existing contract versions.
- The local grammar engine rejected the original source synthesis and source character array repetitions. The catalog now has separately verified versions for those operations. The local proposal parser enforces the original array bounds.
- LM Studio logged that its grammar converter dropped the nonblank regex. Its compatible wire versions omit that regex explicitly. Nexus checks the original nonblank constraint on decoded responses. The original wire schemas remain available for frozen requests.
- The composed PostgreSQL worker committed a turn with a deterministic LM Studio-compatible stream and the new schema version. The physical attempt recorded JSON Schema and streaming. The selected local model validated the compatible story schema in a standalone streaming probe. Live campaign attempts reached the provider but hit an output limit or deadline before acceptance.
