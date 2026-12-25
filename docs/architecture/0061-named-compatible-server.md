# ADR 0061: A compatible profile can name its server

## Status

Accepted on 24 December 2026.

## Context

An OpenAI-compatible profile describes how to talk to a server, but not which server it is. The editor had a list, **Apply server defaults**, that changed the visible fields and then forgot which server was chosen. For most servers that is enough. oMLX behaves differently in two ways that no Chat field describes ([#500](https://github.com/cmacnichol/infinite-quest-nexus/issues/500)):

1. **Its grammar engine limits what a text can contain.** xgrammar cannot produce a quotation mark, a backslash or a line break in a text with a maximum length ([mlc-ai/xgrammar#800](https://github.com/mlc-ai/xgrammar/issues/800)). Every registered schema limits the length of its texts. The answer is valid and passes all checks, but dialogue has no double quotation marks and narration has no line breaks. Nexus then guesses the paragraphs from the sentences, and can put a break inside a spoken line.
2. **Without its optional grammar package it answers all the same.** It sends HTTP 200 and a `Warning` header that says the format was not enforced. Nexus took such an answer for proof that the schema works.

We compared three ways to handle this: a tuned preset that is forgotten again, a provider type of its own, and a saved setting. A provider type repeats the Chat Completions adapter, the credentials, the prices and the archive format for one difference, and existing profiles would have to be created again. A preset cannot change what Nexus does later.

## Decision

**A saved setting names the server.** `configuration.compatibleServer` stands beside `chatCompletions` on an OpenAI-compatible Story text or Auxiliary profile. Its values are `omlx` and `lmstudio`. A profile without it behaves as before. Any other value, provider type or role is refused.

**One table says what a named server does differently.** It is in `packages/contracts/src/compatible-server.ts`. The API, the worker and the smoke tests ask it a question, such as whether a server can use version 1 schemas, and do not compare the name. Only the editor names oMLX itself, because it has its own text for each server.

**One control names the server and one button fills in its settings.** **Server software** replaces the old list, because two lists side by side both offered oMLX and one changed the other. **Apply recommended settings** fills in the Chat fields and the structured output policy for the chosen server. A new profile gets them as soon as a server is chosen. On an existing profile the choice changes nothing but the name, because somebody may have set the other fields on purpose.

**LM Studio is a name without special treatment in requests.** It is saved so that the editor can show what was chosen and recommend the right settings. Requests for text, schemas and records are the same as for an unnamed server. Since [ADR 0062](./0062-reported-context-limits.md), the name also tells Nexus to read the context sizes from LM Studio's own model list.

**A person names the server.** oMLX writes its name into the `owned_by` field of its model list. The editor uses that for a suggestion and saves nothing. A gateway can pass such a list on, and the wrong name would change how stories are written.

**The name is part of the schema evidence where it makes a difference.** The table says for which servers. The route configuration hash contains only those names, so all existing records stay valid for profiles without a name and for profiles that name LM Studio. After a profile names oMLX, its schemas have to be checked again.

**A named oMLX server gets no version 1 schema.** Version 1 has one fixed form for each operation, and that form limits its texts. The smoke test does not send it, the profile does not show it as verified, and a record from elsewhere does not count. With **Use schema when verified** a story turn asks for plain JSON. With **Require verified schema** and without native text execution admission a turn cannot start, and the existing reason `response_schema_v2_required` says so.

**Version 2 schemas stay available on oMLX, with the same limit.** They need a new record after the server is named. A form without the limit is a change of its own, because it needs a new schema name, a check after decoding and a measurement of story quality.

**Nexus reads the warning on every compatible profile.** It looks for a `Warning` header with code 199, the agent `omlx` and a text that says that `response_format` was not enforced. The header is enough evidence, so the profile does not have to name its server. What happens then depends on the policy:

| Policy | Result |
| --- | --- |
| **Require verified schema** | The request stops before the first word is shown, with the reason `provider_schema_not_enforced` |
| **Use schema when verified**, **Legacy JSON** | The answer is used if it passes the ordinary checks |
| A check or a smoke test | No record. The next form of the schema is tried |

The log has `provider_schema_not_enforced` with the operation, the schema version and whether the answer was kept, and never story text.

**The stored diagnostic of the request keeps its four values.** A database constraint names them, and a server that ignores a schema is close enough to `provider_schema_unsupported`. The failure of the job carries the exact reason. So this decision needs no migration.

## What we measured

On 24 December 2026 we sent the same first turn of a made-up campaign to an oMLX server with a Gemma 4 31B model. The action asked for a conversation in direct speech. The counts are from the raw answers:

| Request | Turns | Double quotation marks | Line breaks |
| --- | --- | --- | --- |
| Plain JSON | 5 | 20 to 24 in each | 18 to 20 in each |
| Version 1 schema | 2 | None | None |

Nexus accepted all seven answers at the first try. Two of the turns in plain JSON had the server named and a valid version 1 record, which Nexus did not use. The server listed itself as oMLX for every model. It enforced the schema, so the missing marks come from the grammar and not from the model. For the same reason we could not see its warning. That part is tested only with a made-up server.

## Consequences

- Dialogue and paragraphs are kept on oMLX with **Use schema when verified**, but nothing enforces the format of a story turn there.
- Changing the setting changes the configuration of the profile. Jobs in the queue were prepared for the old one, so let them finish first.
- An older version of Nexus ignores the setting and drops it when the profile is saved. It refuses a System Archive that contains it. Clear the setting before going back.
- Character tracking on an oMLX server without the grammar package now fails its check with a reason that names the cause. Before, the check could pass and the tracking then failed turn after turn.
- A server that ignores a schema and says nothing still cannot be recognized.
