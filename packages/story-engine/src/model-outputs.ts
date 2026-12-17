type OutputRole = "text" | "embedding" | "image";

const MODEL_TYPES = new Map<string, string>([
  ["llm", "text"], ["vlm", "text"], ["chat", "text"], ["text-generation", "text"],
  ["vision-language", "text"], ["text-only", "text"], ["language-model", "text"],
  ["text-to-image", "image"], ["image-generation", "image"], ["feature-extraction", "embedding"],
  ["embeddings", "embedding"], ["reranker", "rerank"]
]);
const KNOWN_OUTPUTS = new Set(["embedding", "text", "image", "video", "audio", "rerank"]);

function outputName(value: unknown): string {
  const key = typeof value === "string" ? value.trim().toLowerCase().replaceAll("_", "-") : "";
  return MODEL_TYPES.get(key) ?? key;
}

/** Prefer output declarations over model families. Input modalities and model names are not evidence. */
export function advertisedOutput(model: Record<string, unknown>, role: OutputRole, capability?: boolean): boolean | null {
  const fields = [model, model.architecture, model.capabilities].flatMap(source => {
    if (!source || typeof source !== "object") return [];
    const row = source as Record<string, unknown>;
    return [row.output_modalities, row.outputModalities, row.supported_output_modalities, row.outputs];
  }).filter(value => value != null);
  const outputs = fields.flatMap(value => Array.isArray(value) && value.length <= 16 ? value : [value]).map(outputName);
  if (outputs.includes(role)) return true;
  if (outputs.length && outputs.every(value => KNOWN_OUTPUTS.has(value))) return false;
  if (capability !== undefined) return capability;
  const types = [model.model_type, model.type, model.kind, model.task, model.pipeline_tag, model.pipelineTag]
    .map(outputName).filter(value => KNOWN_OUTPUTS.has(value));
  return types.length ? types.includes(role) : null;
}
