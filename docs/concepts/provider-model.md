# Provider model

Nexus models external inference as independent role-specific profiles.

```mermaid
flowchart TD
  User["Internal owner UUID"] --> TextProfile["Story text profile"]
  User --> AuxiliaryProfile["Auxiliary model profile (optional)"]
  User --> EmbedProfile["Chronicle embedding profile"]
  User --> ImageProfile["Illustration profile"]
  TextProfile --> TextEndpoint["Text endpoint and credentials"]
  AuxiliaryProfile --> AuxiliaryEndpoint["Text endpoint and credentials"]
  EmbedProfile --> EmbedEndpoint["Embedding endpoint and credentials"]
  ImageProfile --> ImageEndpoint["Image endpoint and credentials"]
```

Each profile owns:

- Provider adapter/type
- Base URL
- Encrypted credential
- Enabled/default state for its role
- Discovered and selected model
- Capability settings and request timeout
- Health and safe diagnostics

One vendor may serve multiple roles, but sharing a hostname does not authorize Nexus to copy credentials or infer model compatibility. Sogni profiles use the dedicated illustration adapter and keep their bearer credential separate even if the same vendor also exposes text APIs. The former Turn Intent classifier role is retired: Story Direction is selected by campaign and player input, while the Story text provider continues to generate and validate narration.

The [Auxiliary model](../nexus-guide/providers/auxiliary.md) does supporting work, such as Flesh out and the small checks during a turn, for every campaign. A campaign can name another Auxiliary profile, or leave the work to its Story text provider. That provider also takes over when there is no Auxiliary model or when it cannot do a task. Both pass the same checks.

Transport diagnostics are bounded and sanitized. They can identify phase, endpoint origin, model, timeout, status class, correlation, and latency without recording prompt bodies or credentials.

Related decisions: [ADR 0008](../architecture/0008-independent-illustration-pipeline.md), [ADR 0012](../architecture/0012-provider-transport-deadlines.md) and [ADR 0060](../architecture/0060-auxiliary-model.md).
