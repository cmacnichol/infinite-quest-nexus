# Story context size and token estimation, 16 December 2026

**Keep the current estimator.** Reducing the writer estimate improved admission for one long prose example. It also increased the largest held-out writer shortfall from 10,753 to 13,002 tokens. Dense identifiers exceeded the existing safety allowance on both the writer and reviewer. A single conversion factor would be unsafe.

## How much space did the history changes recover?

In the [33-turn planner regression](../../tests/unit/generation-context-planner.test.ts), each requested action fails. The history revision removes a repeated summary, repeated threads and only the intent already covered by the selected ledger. It preserves the stable prefix and all selected outcomes. These are local serializer measurements for the two revisions in [ADR 0054](../architecture/0054-story-history-packing-and-evidence.md).

| Campaign limit | Revision | Writer bytes | Estimated input | Ledger directions | Outcomes sent | Outcomes omitted |
|---:|---:|---:|---:|---:|---:|---:|
| 32,000 | 1 | 48,800 | 16,267 | 33 | 33 | 0 |
| 32,000 | 2 | 42,505 | 14,169 | 33 | 33 | 0 |
| 12,000 | 1 | 26,854 | 8,952 | 22 | 14 | 19 |
| 12,000 | 2 | 26,537 | 8,846 | 22 | 16 | 17 |

At 32,000 tokens, the complete writer envelope shrank by 12.9%. At 12,000, the planner used the recovered room for two more outcomes. A separate reviewer-limit test admitted exactly eleven outcomes with the same manifest used for measurement.

## What did the provider count?

We sent synthetic Chat Completions requests to the selected oMLX route running `Qwen4-35B-A3B-Uncensored-MLX-AD-8bit`. The sample includes 26 successful physical requests, with one identical retry each for the short writer and short reviewer. The first writer retry reused 3,275 of 3,279 input tokens. The reviewer retry reused 2,855 of 2,859. Cached tokens occupy the model window and remain in the reported total.

Each pair used the Nexus writer or continuity reviewer serializer and the usage returned by that HTTP call. Physical attempt ID, payload hash, provider, model, route fingerprint and operation identify the pair. The fingerprint covers the selected endpoint and synthetic configuration. The evaluation separates operation and response format. The streaming writer and non-streaming reviewer each reserved 16 output tokens. The experiment measured input occupancy only. It did not test output quality, commit a campaign turn or send real history.

An earlier HTTP 507 and a refused connection produced no usage. The successful panel began after recovery. The prior cache probes lacked a paired full-envelope estimate and payload hash, so they are excluded. The four production samples that motivated this work have different lengths and no matching route evidence in this panel. Their apparent savings cannot be transferred to this model.

### Held-out cases

| Workload | Campaign context estimate | Writer estimate | Writer input | Reviewer estimate | Reviewer input |
|---|---:|---:|---:|---:|---:|
| Short prose | 543 | 5,938 | 3,531 | 3,296 | 3,382 |
| Long prose | 12,563 | 18,451 | 16,355 | 25,265 | 29,672 |
| Escaped quotes, backslashes and newlines | 2,900 | 8,589 | 6,785 | 8,509 | 10,355 |
| Multilingual prose and emoji | 4,875 | 10,383 | 6,579 | 10,180 | 9,924 |
| Dense hexadecimal identifiers | 10,335 | 16,066 | 26,819 | 19,887 | 35,963 |
| Strict JSON Schema | 3,942 | 10,125 | 8,233 | 10,360 | 12,155 |

The campaign estimate covers selected context. The writer estimate covers the entire serialized request, including instructions and wire framing. The reviewer receives its own evidence and candidate projection. Both provider columns report total input. All cases except the last used JSON object mode.

The dense case is a stress test of long opaque strings. With the existing 20% plus 1,024-token safety allowance, the writer would budget 20,304 input tokens and the reviewer 24,889. The observed inputs exceeded those amounts by **6,515** and **11,074**. This demonstrates an admission risk near a smaller window. The tested provider accepted the requests in a larger window.

## Calibration and admission replay

Training and validation used separate synthetic records. In table order the training counts were 1, 110, 20, 20, 8 and 8 facts. The held-out counts were 4, 152, 44, 42, 105 and 46. The dense case used three concatenated SHA-256 hex digests per fact. Retries count once per payload for fitting and evaluation, using the largest reported occupancy. The evaluator rejects overlapping training and held-out payloads and duplicate physical attempt IDs. It distinguishes missing input usage from a reported zero.

For each operation and format we rounded the largest training ratio of input to estimate upward to a whole percentage point. The five JSON object test cases per operation produced these results.

| Operation | Trial multiplier | Mean absolute error before | Mean absolute error after | Cases underestimated before | Cases underestimated after | Cases beyond safety after |
|---|---:|---:|---:|---:|---:|---:|
| Writer | 0.86 | 4,173 | 3,604 | 1 | 2 | 1 |
| Reviewer | 1.31 | 4,534 | 3,695 | 4 | 1 | 1 |

The [offline admission test](../../tests/unit/story-token-estimate.test.ts) replays two discrete envelope sizes through the production context budgeter. With a campaign limit of 12,563, writer window of 22,000, reviewer window of 45,000 and 16 reserved output tokens per call, the baseline admitted the four-fact base. The trial admitted the expansion to 152 facts. Reducing the reviewer window to 40,000 or the campaign limit to 12,562 rejected the expansion again. These two measured sizes do not determine how many intermediate facts would fit.

Neither JSON object trial passed the held-out safety check. Each strict schema group had only one training request and one validation request. The evidence does not justify changing admission for any route. Existing jobs, retries, changed routes and new jobs all retain `story-token-estimate-v1`, the existing safety allowance and separate writer and reviewer reserves. No estimator rollback is needed. A future trial should test a model-matched tokenizer or a separate conservative cost for dense strings on fresh held-out samples and longer histories.

## Reproduce the analysis

Run the [offline evaluator](../../scripts/evaluate-story-token-estimates.ts) from the repository root. It reads the [content-free observations](../../tests/fixtures/history-coverage/story-token-observations.json) and makes no provider requests.

```sh
node --import tsx scripts/evaluate-story-token-estimates.ts
node node_modules/vitest/vitest.mjs run --dir tests/unit tests/unit/story-token-estimate.test.ts
```

To evaluate another panel, pass its JSON file path as the first argument. Use [pairStoryTokenUsage](../../scripts/lib/story-token-estimates.ts) in the measurement harness to validate the dispatched body hash and physical identity before discarding the body. Supply normalized observed usage, including cache reads in the input total. Leave unavailable counts absent. Preserve separate physical IDs on retries and keep the same payload in one split.
