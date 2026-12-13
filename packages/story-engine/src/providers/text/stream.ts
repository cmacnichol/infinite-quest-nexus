import type { classifyResponseFormatFailure } from "../../provider-response-format.js";
import { responseStartTimes, transportFailure } from "../../provider-http.js";
import { MAX_PROVIDER_SSE_RESPONSE_BYTES, ProviderResponseTooLargeError } from "../../provider-response.js";
import { observedProviderUsage, reportedProviderCost } from "../../provider-usage.js";
import type { TextProviderProfile } from "../../providers.js";

/** Server-sent event reading and the response evidence shared by the text dialects. */

export async function readSseStream(
  response: Response,
  onChunk: (delta: string, accumulated: string) => void | Promise<void>,
  profile: TextProviderProfile,
  operation: string,
  url: string,
  strictResponseContract = false,
  onStructuredError?: (frame: unknown) => void
): Promise<{ content: string; finalData: Record<string, any>; allData: Record<string, any>[]; terminalSignal: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Response body stream is not readable.");
  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let finalData: Record<string, any> = {};
  const allData: Record<string, any>[] = [];
  let receivedBytes = 0;
  let sawDone = false;
  const nativeLmStudio = profile.providerType === "lmstudio" && new URL(url).pathname.endsWith("/api/v1/chat");

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_PROVIDER_SSE_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ProviderResponseTooLargeError(MAX_PROVIDER_SSE_RESPONSE_BYTES);
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n\r?\n/);
      buffer = lines.pop() || "";
      for (const block of lines) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        for (const dataStr of dataLines) {
          if (!dataStr) continue;
          if (dataStr === "[DONE]") {
            sawDone = true;
            continue;
          }
          try {
            const event = JSON.parse(dataStr);
            if (nativeLmStudio && typeof event.type === "string" && event.type.startsWith("reasoning.")) continue;
            const parsed = nativeLmStudio && event.type === "chat.end" && event.result && typeof event.result === "object"
              ? { ...event.result, type: event.type } : event;
            allData.push(parsed);
            finalData = { ...finalData, ...parsed };
            if (onStructuredError && isStructuredSseError(parsed)) onStructuredError(parsed);
            let delta = "";
            if (typeof parsed.content === "string" && parsed.type?.includes("delta")) {
              delta = parsed.content;
            } else if (parsed.choices?.[0]?.delta?.content !== undefined) {
              delta = String(parsed.choices[0].delta.content || "");
            } else if (typeof parsed.choices?.[0]?.text === "string") {
              delta = parsed.choices[0].text;
            } else if (Array.isArray(parsed.output)) {
              const lastMsg = parsed.output.findLast?.((item: any) => item?.type === "message" || item?.type === "message.delta");
              if (lastMsg?.content && typeof lastMsg.content === "string") {
                if (lastMsg.content.startsWith(accumulated)) {
                  delta = lastMsg.content.slice(accumulated.length);
                } else if (!accumulated.startsWith(lastMsg.content)) {
                  delta = lastMsg.content;
                }
              }
            }
            if (delta) {
              accumulated += delta;
              await onChunk(delta, accumulated);
            }
          } catch {
            if (strictResponseContract) throw new Error("Provider returned malformed SSE data for the prepared response contract.");
            // Legacy streams tolerate malformed or non-json SSE event data.
          }
        }
      }
    }
  } catch (error) {
    const failure = transportFailure(profile, operation, url, error, responseStartTimes.get(response) ?? Date.now());
    Object.assign(failure, {
      ...responseContractStreamEvidence(response, allData, finalData, accumulated),
      partialContent: accumulated,
      observedUsage: observedProviderUsage(allData.findLast((item) => item.usage)?.usage ?? finalData.usage),
      observedReportedCost: reportedProviderCost(allData.findLast((item) => item.usage)?.usage ?? finalData.usage)
    });
    throw failure;
  } finally {
    reader.releaseLock();
  }
  return { content: accumulated, finalData, allData, terminalSignal: sawDone || streamHasTerminalFinishReason(allData, finalData) };
}

export type ResponseContractEvidence = {
  responseId: string | null;
  returnedModel: string | null;
  returnedProviderRoute: string | null;
  partialContent: string;
  diagnosticCode: ReturnType<typeof classifyResponseFormatFailure>;
};

export function safeResponseIdentity(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : null;
}

export function safeObservedIdentity(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
    && !/[\u0000-\u001F\u007F-\u009F]/.test(value) ? value : null;
}

export function responseContractEvidence(response?: Response, data?: Record<string, any>, partialContent = ""): ResponseContractEvidence {
  const responseId = safeResponseIdentity(response?.headers.get("x-generation-id"))
    ?? safeResponseIdentity(data?.id) ?? safeResponseIdentity(data?.response_id);
  return {
    responseId,
    returnedModel: safeObservedIdentity(data?.model) ?? safeObservedIdentity(data?.model_instance_id),
    returnedProviderRoute: safeObservedIdentity(data?.provider),
    partialContent,
    diagnosticCode: null
  };
}

export function responseContractStreamEvidence(response: Response, data: Record<string, any>[], finalData: Record<string, any>, partialContent: string): ResponseContractEvidence {
  const first = (key: string) => data.map((item) => item[key]).find((value) => typeof value === "string" && value);
  return {
    ...responseContractEvidence(response, {
      id: first("id") ?? finalData.id,
      response_id: first("response_id") ?? finalData.response_id,
      model: first("model") ?? finalData.model,
      model_instance_id: first("model_instance_id") ?? finalData.model_instance_id,
      provider: first("provider") ?? finalData.provider
    }, partialContent)
  };
}

export function responseRefusal(data: Record<string, any> | undefined, allData: Record<string, any>[] = []): boolean {
  const events = [data, ...allData];
  const explicitRefusals = events.flatMap((item) => [
    item?.refusal,
    ...(Array.isArray(item?.choices) ? item.choices.flatMap((choice: any) => [choice?.message?.refusal, choice?.delta?.refusal]) : [])
  ]);
  if (explicitRefusals.some((value) => typeof value === "string" && value.trim().length > 0)) return true;
  const values = events.flatMap((item) => [
    item?.type, item?.refusal, item?.finish_reason, item?.status, item?.incomplete_details?.reason,
    item?.error?.code, item?.error?.type,
    ...(Array.isArray(item?.choices) ? item.choices.flatMap((choice: any) => [choice?.message?.refusal, choice?.delta?.refusal, choice?.finish_reason]) : [])
  ]);
  return values.some((value) => typeof value === "string" && /refusal|content_filter/i.test(value));
}

export function isStructuredSseError(item: Record<string, any>): boolean {
  return item?.type === "error" || (item?.error != null && typeof item.error === "object");
}

export function streamHasTerminalFinishReason(allData: Record<string, any>[], finalData: Record<string, any>): boolean {
  return [finalData, ...allData].some((item) => item?.finish_reason !== null && item?.finish_reason !== undefined
    || (Array.isArray(item?.choices) && item.choices.some((choice: any) => choice?.finish_reason !== null && choice?.finish_reason !== undefined)));
}
