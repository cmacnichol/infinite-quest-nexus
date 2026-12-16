# Chat schema selection and visible answers

Reviewed 2026-12-15 for [#337](https://github.com/cmacnichol/infinite-quest-nexus/issues/337) and [#384](https://github.com/cmacnichol/infinite-quest-nexus/issues/384).

The OpenAI [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) distinguishes JSON object mode from a strict JSON Schema. The [Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs) requires closed objects and all properties required. A refusal or a truncated response can lack an answer. Only assistant content or its streamed content deltas supply the answer.

[LM Studio](https://lmstudio.ai/docs/developer/openai-compat/structured-output) describes schema output on Chat Completions, parsed from message content. The [local observations](lmstudio.md) include a model returning the requested bytes only in reasoning. Neither that behavior nor support for JSON Schema in [oMLX's request model](https://github.com/jundot/omlx/blob/main/omlx/api/openai_models.py) establishes that reasoning is public answer content or that every keyword works on every backend. No new live oMLX test was run.

At d1199f34 a simulated compatible server could pass with empty content and schema-valid reasoning. An unrelated invalid prompt caused three schema requests. Both should stop on the first failure. A rejected keyword such as the observed unsupported `uniqueItems` can justify a grammar variant. A variant omitting pattern or uniqueness constraints still has to pass the original checks locally. Only a specific schema rejection permits trying another encoding of the same operation and semantic version. Require one successful hash across whole repairs and streaming when enabled.

Retrying without `response_format` is a separate Legacy JSON compatibility behavior. It provides no schema evidence. Required requests never take that path. Keep account and policy failures ahead of any message-based fallback. See [OpenAI error codes](https://developers.openai.com/api/docs/guides/error-codes).
