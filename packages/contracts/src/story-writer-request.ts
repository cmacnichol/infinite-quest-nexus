import { z } from "zod";

/**
 * The leading `authoritative_context` keys whose values are the same on every turn of a campaign: the world's rules
 * and canon. Both layouts start with them. The facts and the ledger after them grow on most turns.
 */
const CROSS_TURN_CONTEXT_KEYS: readonly string[] = ["authoritativeRules", "worldCanon"];

/**
 * The start of a story request input that repeats on every turn of the campaign, or null when the input has none.
 * A provider that matches a cached prompt only at a marked position (ADR 0053) places its cache marker here: a marker
 * after the facts or the ledger would move on most turns and never be read. The input is a JSON serialization, so the
 * prefix is rebuilt from the parsed values and accepted only when the input starts with exactly those bytes.
 */
export function crossTurnInputPrefix(input: string): string | null {
  const opening = "{\"authoritative_context\":{";
  if (!input.startsWith(opening)) return null;
  let context: unknown;
  try {
    context = (JSON.parse(input) as { authoritative_context?: unknown }).authoritative_context;
  } catch {
    return null;
  }
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const entries: string[] = [];
  for (const key of Object.keys(context)) {
    if (!CROSS_TURN_CONTEXT_KEYS.includes(key)) break;
    entries.push(`${JSON.stringify(key)}:${JSON.stringify((context as Record<string, unknown>)[key])}`);
  }
  if (!entries.length) return null;
  const prefix = opening + entries.join(",");
  return input.startsWith(prefix) && input.length > prefix.length ? prefix : null;
}

const message = z.object({ role: z.enum(["user", "assistant", "developer", "system"]), content: z.unknown() });
const writerWire = z.object({
  model: z.string().optional(),
  system_prompt: z.string().optional(),
  system: z.unknown().optional(),
  instructions: z.string().optional(),
  messages: z.array(message).optional(),
  input: z.union([z.string(), z.array(message)]).optional(),
  prompt_cache_options: z.object({ mode: z.literal("explicit") }).optional(),
  output_config: z.object({ format: z.object({ type: z.string() }) }).optional()
});
const text = z.object({ type: z.literal("text"), text: z.string().min(1) }).strict();
const markedText = z.tuple([
  text.extend({ cache_control: z.object({ type: z.literal("ephemeral"), ttl: z.literal("1h").optional() }).strict() }),
  text
]);
const explicitPrefix = z.tuple([z.object({
  type: z.literal("input_text"), text: z.string().min(1),
  prompt_cache_breakpoint: z.object({ mode: z.literal("explicit") }).strict()
}).strict()]);

/** Only the original user input carries Story authority. Never search a
 * rejected draft or a later recovery request for a replacement envelope. */
export function readStoryWriterRequest(value: unknown) {
  const wire = writerWire.safeParse(value).data;
  if (!wire || (wire.messages !== undefined && wire.input !== undefined)) return null;
  const responses = Array.isArray(wire.input);
  const messages = wire.messages ?? (Array.isArray(wire.input) ? wire.input : []);
  const instruction = messages[0]?.role === "developer" || messages[0]?.role === "system" ? messages[0] : null;
  const index = instruction ? 1 : 0;
  const first = messages[index];
  let input: string;
  if (typeof wire.input === "string") {
    // LM Studio native folds recovery into the input string.
    input = wire.input.split("\n\nREJECTED RESPONSE TO REWRITE:\n", 1)[0]!
      .split("\n\nRECOVERY REQUIREMENT:\n", 1)[0]!;
  } else if (first?.role !== "user") {
    return null;
  } else if (responses) {
    // Responses revision 6 can split a single envelope across adjacent
    // user messages. Earlier revisions send one complete string.
    const prefix = wire.prompt_cache_options ? explicitPrefix.safeParse(first.content).data?.[0].text : first.content;
    if (typeof prefix !== "string") return null;
    const next = messages[index + 1];
    if (next?.role === "user" && typeof next.content === "string" && crossTurnInputPrefix(prefix + next.content) === prefix) {
      input = prefix + next.content;
    } else if (!wire.prompt_cache_options) {
      input = prefix;
    } else {
      return null;
    }
  } else if (typeof first.content === "string") {
    input = first.content;
  } else {
    // Anthropic and OpenRouter put both text blocks in one user message.
    const blocks = markedText.safeParse(first.content).data;
    if (!blocks) return null;
    input = blocks[0].text + blocks[1].text;
    // Historical Anthropic schema requests already carried a trusted split.
    if (wire.output_config?.format.type !== "json_schema" && crossTurnInputPrefix(input) !== blocks[0].text) return null;
  }
  try {
    const envelope: unknown = JSON.parse(input);
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
    const system = JSON.stringify([wire.instructions, wire.system, wire.system_prompt, instruction]);
    return { input, envelope: envelope as Record<string, unknown>, model: wire.model, system };
  } catch { return null; }
}
