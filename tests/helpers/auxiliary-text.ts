import { createAuxiliaryTextResolver, type AuxiliaryTextPorts } from "../../services/runtime/src/auxiliary-text.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

export const auxiliaryProfileId = "a0000000-0000-4000-8000-000000000001";

/** An Auxiliary model as a test sets it. An error stands for a profile that cannot be used, such as one without a model. */
export type AuxiliaryMock = Error | (Partial<Omit<RuntimeTextExecution, "execute">> & { execute: unknown });

type StoryMocks = { resolution: { resolveDirect: unknown }; execution: { text: unknown } };

/**
 * Adds the real Auxiliary resolver to mocked story providers. The Auxiliary model is read for each task, so a test can set it
 * later. Null, or nothing: the owner has none, which is also what the database answers for a disabled one. A campaign is on
 * Default unless a test says otherwise.
 */
export function withAuxiliaryText<P extends StoryMocks>(providers: P, auxiliary: () => AuxiliaryMock | null = () => null, choice: () => string | Promise<string> = () => "default") {
  const story = { resolve: providers.resolution.resolveDirect as (request: unknown) => Promise<never>, text: providers.execution.text as (...input: unknown[]) => Promise<object> };
  const ports: AuxiliaryTextPorts = {
    readCampaignChoice: async () => choice(),
    async resolveDirect(request) {
      if (request.providerRole !== "auxiliary") return story.resolve(request);
      const model = auxiliary();
      if (model instanceof Error) throw model;
      return (model ? { status: "resolved", requestedRole: "auxiliary", resolvedRole: "auxiliary", providerProfileId: auxiliaryProfileId, providerType: "openrouter", model: model.model ?? "auxiliary-model" }
        : { status: "unconfigured", requestedRole: "auxiliary", resolvedRole: null }) as never;
    },
    async loadTextExecution(ownerUserId, id, providerRole, model) {
      if (providerRole === "text") return { id, ...await story.text({ ownerUserId }, id, "text", model) } as never;
      return { id, providerRole, model, contextWindowTokens: Number.POSITIVE_INFINITY, maxOutputTokens: 1000, ...auxiliary() } as never;
    }
  };
  return { ...providers, resolveAuxiliaryText: createAuxiliaryTextResolver(ports) };
}
