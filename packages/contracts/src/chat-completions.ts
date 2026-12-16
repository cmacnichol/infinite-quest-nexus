import { z } from "zod";

export const chatCompletionsSchema = z.object({
  preset: z.enum(["modern", "legacy"]),
  tokenLimitField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  instructionRole: z.enum(["system", "developer"]).optional(),
  sampling: z.boolean().optional(),
  streamUsageOption: z.boolean().optional(),
  jsonObject: z.boolean().optional()
}).strict();

export type ChatCompletions = Readonly<z.infer<typeof chatCompletionsSchema>>;

/** A missing preset is an existing profile. Keep its original bytes. */
export function resolveChatCompletions(configuration?: Readonly<Record<string, unknown>>) {
  const settings = configuration?.chatCompletions === undefined ? undefined : chatCompletionsSchema.parse(configuration.chatCompletions);
  const modern = settings?.preset === "modern";
  return {
    preset: modern ? "modern" : "legacy",
    tokenLimitField: settings?.tokenLimitField ?? (modern ? "max_completion_tokens" : "max_tokens"),
    instructionRole: settings?.instructionRole ?? (modern ? "developer" : "system"),
    sampling: settings?.sampling ?? !modern,
    streamUsageOption: settings?.streamUsageOption ?? !modern,
    jsonObject: settings?.jsonObject ?? true
  } as const;
}
