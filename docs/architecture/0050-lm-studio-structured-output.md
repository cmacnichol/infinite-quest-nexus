# ADR 0050: LM Studio structured output transport

## Status

Accepted

## Decision

An LM Studio text profile retains its model, endpoint identity, credential and provider type. Requests with a prepared JSON Schema contract use the provider's OpenAI-compatible Chat Completions endpoint. Legacy requests use native chat. The prepared request serializer marks the compatible route and measures the exact body that dispatch sends.

Chat Completions receives the full Nexus-assembled context as messages. Only the legacy native transport accepts a prior response ID. A schema-bound call does not depend on provider-side response state.

The operator verification registry binds each LM Studio record to the exact endpoint, model, adapter protocol, invocation, schema and delivery mode. LM Studio model inventory can omit response-format advertising. An exact current probe can establish support in that case. An explicit negative capability remains a rejection. Generic text calls without a Nexus operation contract cannot use Required policy.

The source synthesis and source character registries retain their original wire versions. They also offer separately verified versions for grammar engines that cannot compile the large array repetitions. The source proposal parser enforces the original array limits after generation.

LM Studio's grammar converter drops the pattern used for nonblank strings. Nexus registers compatible wire versions without that pattern and checks the original constraint after decoding provider JSON. The existing schema versions and the paragraph encoding rules retain their identities for previously frozen jobs.

## Amendment 2026-12-15: OpenAI-compatible profiles

The same evidence rule now applies to the OpenAI-compatible provider type (issue 334). Before, such a profile needed a verification record and a model list that advertised `response_format` in `supported_parameters`. That field is OpenRouter's; OpenAI's model list describes a model by `id`, `object`, `created` and `owned_by`, and names no parameters. The old rule therefore blocked every server that follows the standard, including LM Studio's compatible endpoint, although a probe of those servers passed every schema-bound request. A current record is now enough when the model list states no parameters. A list that states parameters and leaves out `response_format` remains a rejection. OpenRouter is unchanged: its model list must advertise `response_format` and `structured_outputs`. The capability declaration of each provider type carries the rule (`responseContracts.modelEvidence`).

## Consequences

An operator verifies the schemas supported by a configured local model before requiring them. New text work can use those verified schemas without a second provider profile. Native chat remains available for compatibility and for operations without current verification under the automatic policy. The existing deadline, credential scope, destination policy and transactional turn acceptance apply to both routes.
