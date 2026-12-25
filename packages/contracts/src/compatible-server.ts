import { z } from "zod";
import type { ContextLimitSource } from "./model-context-limits.js";

/** Server software a person can name on an OpenAI-compatible profile. Absent means other or unknown software. */
export const compatibleServerSchema = z.enum(["omlx", "lmstudio"]);
export type CompatibleServer = z.infer<typeof compatibleServerSchema>;

export type CompatibleServerBehavior = Readonly<{
  /** `owned_by` in the server's model list, if it names the server. A gateway can rewrite it, so it may suggest the setting and never set it. */
  modelOwner: string | null;
  /**
   * Whether the server can write a quotation mark or a line break in a text whose length a schema limits. A server
   * that cannot replaces or drops them. Version 1 schemas limit every text and have no other form, so such a server
   * gets none.
   */
  escapesInLimitedText: boolean;
  /**
   * Whether schema records are kept apart from those of an unnamed server. A server that Nexus treats differently
   * needs it, because its records say something else. Without it the name changes nothing and older records stay valid.
   */
  ownRecords: boolean;
  /**
   * Where the server states how much context its models hold. LM Studio leaves it out of the OpenAI-compatible list and
   * has a list of its own. Another server may answer that address with something else, so only a named LM Studio is asked.
   */
  contextLimits: ContextLimitSource;
}>;

/** What differs between servers that speak the same API. Code reads this table and does not compare server names. */
const COMPATIBLE_SERVERS: Readonly<Record<CompatibleServer, CompatibleServerBehavior>> = Object.freeze({
  // xgrammar 0.2.9: a length limit gives a character class without `"`, `\`, CR and LF, and without an escape.
  omlx: Object.freeze({ modelOwner: "omlx", escapesInLimitedText: false, ownRecords: true, contextLimits: "model_list" }),
  // The requests and the schemas are those of an unnamed server. Only the recommended settings and the source of the context limits differ.
  lmstudio: Object.freeze({ modelOwner: null, escapesInLimitedText: true, ownRecords: false, contextLimits: "lmstudio_model_list" })
});

/** The saved server, or `undefined` for other software and for a value this version does not know. */
export function compatibleServer(configuration?: Readonly<Record<string, unknown>>): CompatibleServer | undefined {
  return compatibleServerSchema.safeParse(configuration?.compatibleServer).data;
}

/** Whether a version 1 schema may be sent to, or recorded for, the server of this profile. */
export function acceptsSchemasV1(configuration?: Readonly<Record<string, unknown>>): boolean {
  const server = compatibleServer(configuration);
  return !server || COMPATIBLE_SERVERS[server].escapesInLimitedText;
}

/** A choice in the editor that is not saved yet. Empty means other or unknown software. */
export const compatibleServerChoiceSchema = compatibleServerSchema.or(z.literal(""));
export type CompatibleServerChoice = z.infer<typeof compatibleServerChoiceSchema>;

/** The configuration as it would be with this choice. */
export function withCompatibleServer<T extends Readonly<Record<string, unknown>>>(
  configuration: T, choice: CompatibleServerChoice
): Omit<T, "compatibleServer"> & { compatibleServer?: CompatibleServer } {
  const { compatibleServer: _saved, ...rest } = configuration;
  return { ...rest, ...(choice ? { compatibleServer: choice } : {}) };
}

/** Where to read the context limits of this profile's models. */
export function contextLimitSource(configuration?: Readonly<Record<string, unknown>>): ContextLimitSource {
  const server = compatibleServer(configuration);
  return server ? COMPATIBLE_SERVERS[server].contextLimits : "model_list";
}

/** The server that is part of the identity of a schema record, or `undefined` when its name changes nothing. */
export function compatibleServerForRecords(configuration?: Readonly<Record<string, unknown>>): CompatibleServer | undefined {
  const server = compatibleServer(configuration);
  return server && COMPATIBLE_SERVERS[server].ownRecords ? server : undefined;
}

/** The server a model list row names, for a suggestion that a person confirms. */
export function advertisedCompatibleServer(model: Readonly<Record<string, unknown>>): CompatibleServer | undefined {
  return compatibleServerSchema.options.find((server) => COMPATIBLE_SERVERS[server].modelOwner !== null
    && COMPATIBLE_SERVERS[server].modelOwner === model.owned_by);
}
