import { GoogleGenAI, type HttpOptions, type Interactions } from "@google/genai";
import { z } from "zod";
import {
  AdapterHttpError,
  type FetchLike,
  type LlmAdapterSuccess,
  type LlmCallInput,
  type ProbeResult,
} from "./types.js";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

export interface GeminiClientConfig {
  apiKey: string;
  baseUrl?: string;
  proxyBaseUrl?: string;
  useProxy?: boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

interface CapturedResponseMeta {
  status?: number;
  retryAfterHeader?: string;
}

function createTrackingFetch(
  fetchImpl: FetchLike,
  meta: CapturedResponseMeta,
): FetchLike {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    meta.status = response.status;
    meta.retryAfterHeader = response.headers.get("retry-after") ?? undefined;
    return response;
  };
}

function createGeminiClient(
  config: GeminiClientConfig,
  meta: CapturedResponseMeta,
): GoogleGenAI {
  const effectiveFetch: FetchLike = config.fetchImpl ?? globalThis.fetch;
  const trackingFetch = createTrackingFetch(effectiveFetch, meta);

  const httpOptions: HttpOptions = {
    fetch: trackingFetch as unknown as HttpOptions["fetch"],
    retryOptions: { attempts: 1 },
  };

  if (config.timeoutMs !== undefined) {
    httpOptions.timeout = config.timeoutMs;
  }

  const targetBaseUrl = (config.baseUrl ?? DEFAULT_GEMINI_BASE_URL).replace(
    /\/+$/,
    "",
  );
  if (config.proxyBaseUrl && config.useProxy !== false) {
    const normalizedProxy = config.proxyBaseUrl.replace(/\/+$/, "");
    httpOptions.baseUrl = `${normalizedProxy}/v1/proxy/llm`;
    httpOptions.headers = {
      "X-Target-URL": targetBaseUrl,
    };
  } else if (config.baseUrl) {
    httpOptions.baseUrl = targetBaseUrl;
  }

  return new GoogleGenAI({
    apiKey: config.apiKey,
    httpOptions,
  });
}

function toAdapterHttpError(
  err: unknown,
  meta: CapturedResponseMeta,
): AdapterHttpError {
  if (err instanceof AdapterHttpError) {
    return err;
  }

  const errObj =
    typeof err === "object" && err !== null
      ? (err as Record<string, unknown>)
      : undefined;

  const message =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(err);

  const rawStatus =
    typeof errObj?.status === "number"
      ? errObj.status
      : typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : meta.status;

  let retryAfterHeader = meta.retryAfterHeader;
  if (!retryAfterHeader && errObj?.headers && typeof errObj.headers === "object") {
    const hdrs = errObj.headers as { get?: (name: string) => string | null };
    if (typeof hdrs.get === "function") {
      retryAfterHeader = hdrs.get("retry-after") ?? undefined;
    }
  }

  const isAbortOrTimeout =
    (err instanceof Error &&
      (err.name === "AbortError" ||
        err.name === "TimeoutError" ||
        /timeout|timed out/i.test(err.message))) ||
    rawStatus === 408 ||
    rawStatus === 504;

  const status =
    typeof rawStatus === "number" && rawStatus > 0
      ? rawStatus
      : isAbortOrTimeout
        ? 504
        : 503;

  return new AdapterHttpError(message, {
    status,
    retryAfterHeader,
    isTimeout: isAbortOrTimeout,
    cause: err,
  });
}

function extractTextFromInteraction(
  interaction: Pick<Interactions.Interaction, "output_text" | "steps">,
): string {
  if (typeof interaction.output_text === "string" && interaction.output_text.length > 0) {
    return interaction.output_text;
  }

  const parts: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const item of step.content ?? []) {
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
  }
  return parts.join("");
}

function extractGroundingUrls(
  steps: Interactions.Interaction["steps"],
): string[] {
  const urls = new Set<string>();

  for (const step of steps ?? []) {
    if (step.type === "model_output") {
      for (const item of step.content ?? []) {
        if (item.type !== "text") continue;
        for (const annotation of item.annotations ?? []) {
          if (
            annotation.type === "url_citation" &&
            typeof annotation.url === "string" &&
            annotation.url.length > 0
          ) {
            urls.add(annotation.url);
          }
        }
      }
    } else if (step.type === "google_search_result") {
      for (const res of step.result ?? []) {
        const record = res as Record<string, unknown>;
        if (typeof record.url === "string" && record.url.length > 0) {
          urls.add(record.url);
        }
      }
    }
  }

  return Array.from(urls);
}

function buildInteractionInput(
  input: LlmCallInput,
): Interactions.CreateModelInteractionParamsNonStreaming["input"] {
  if (!input.images || input.images.length === 0) {
    return input.prompt;
  }

  const blocks: Array<Interactions.TextContent | Interactions.ImageContent> = [
    ...input.images.map(
      (img): Interactions.ImageContent => ({
        type: "image",
        mime_type: img.mimeType as Interactions.ImageContent["mime_type"],
        data: img.base64Data,
      }),
    ),
    { type: "text", text: input.prompt },
  ];
  return blocks;
}

export async function callGeminiInteraction(
  clientConfig: GeminiClientConfig,
  model: string,
  input: LlmCallInput,
): Promise<LlmAdapterSuccess> {
  const meta: CapturedResponseMeta = {};
  const ai = createGeminiClient(
    {
      ...clientConfig,
      timeoutMs: input.timeoutMs ?? clientConfig.timeoutMs,
    },
    meta,
  );

  const schemaObj =
    input.jsonSchema ??
    (input.outputSchema
      ? (z.toJSONSchema(input.outputSchema, {
          unrepresentable: "any",
        }) as Record<string, unknown>)
      : undefined);

  const generationConfig: Interactions.GenerationConfig = {};
  if (input.thinkingLevel) {
    generationConfig.thinking_level = input.thinkingLevel;
  }
  if (input.maxOutputTokens !== undefined) {
    generationConfig.max_output_tokens = input.maxOutputTokens;
  }
  if (input.temperature !== undefined) {
    generationConfig.temperature = input.temperature;
  }

  const baseParams: Omit<
    Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
    "stream"
  > = {
    model,
    input: buildInteractionInput(input),
    ...(input.systemInstruction
      ? { system_instruction: input.systemInstruction }
      : {}),
    ...(schemaObj
      ? {
          response_format: {
            type: "text" as const,
            mime_type: "application/json" as const,
            schema: schemaObj,
          },
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0
      ? { generation_config: generationConfig }
      : {}),
    ...(input.enableSearchGrounding
      ? { tools: [{ type: "google_search" as const }] }
      : {}),
  };

  try {
    const requestOptions = {
      maxRetries: 0,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeout: input.timeoutMs } : {}),
    };

    if (input.stream && input.onTextDelta) {
      const streamParams: Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming =
        {
          ...baseParams,
          stream: true,
        };
      const stream = await ai.interactions.create(streamParams, requestOptions);
      let streamedText = "";
      let completedInteraction:
        | {
            steps?: Interactions.Interaction["steps"];
            usage?: Interactions.Interaction["usage"];
            output_text?: string;
          }
        | undefined;

      for await (const event of stream) {
        if (event.event_type === "step.delta") {
          if (event.delta.type === "text" && typeof event.delta.text === "string") {
            streamedText += event.delta.text;
            input.onTextDelta(event.delta.text);
          }
        } else if (event.event_type === "interaction.completed") {
          completedInteraction = event.interaction as typeof completedInteraction;
        }
      }

      const finalText =
        streamedText.length > 0
          ? streamedText
          : completedInteraction
            ? extractTextFromInteraction(completedInteraction)
            : "";

      const inputTokens =
        completedInteraction?.usage?.total_input_tokens ??
        Math.ceil(input.prompt.length / 4);
      const outputTokens =
        completedInteraction?.usage?.total_output_tokens ??
        Math.ceil(finalText.length / 4);
      const groundingUrls = extractGroundingUrls(completedInteraction?.steps);

      return {
        text: finalText,
        inputTokens,
        outputTokens,
        groundingUrls,
        rawResponse: completedInteraction,
      };
    }

    const params: Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming =
      {
        ...baseParams,
        stream: false,
      };
    const interaction = await ai.interactions.create(params, requestOptions);
    const text = extractTextFromInteraction(interaction);
    const inputTokens =
      interaction.usage?.total_input_tokens ?? Math.ceil(input.prompt.length / 4);
    const outputTokens =
      interaction.usage?.total_output_tokens ?? Math.ceil(text.length / 4);
    const groundingUrls = extractGroundingUrls(interaction.steps);

    return {
      text,
      inputTokens,
      outputTokens,
      groundingUrls,
      rawResponse: interaction,
    };
  } catch (err) {
    throw toAdapterHttpError(err, meta);
  }
}

export async function embedWithGemini(
  clientConfig: GeminiClientConfig,
  model: string,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  const meta: CapturedResponseMeta = {};
  const ai = createGeminiClient(clientConfig, meta);
  try {
    const response = await ai.models.embedContent({
      model,
      contents: texts,
      ...(signal ? { config: { abortSignal: signal } } : {}),
    });
    return (response.embeddings ?? []).map((item) => item.values ?? []);
  } catch (err) {
    throw toAdapterHttpError(err, meta);
  }
}

export async function probeGeminiKey(
  clientConfig: GeminiClientConfig,
  model: string,
  keyId?: string,
): Promise<ProbeResult> {
  const startedAt = Date.now();
  try {
    await callGeminiInteraction(clientConfig, model, {
      prompt: "Reply with OK.",
      maxOutputTokens: 1,
      thinkingLevel: "minimal",
      timeoutMs: clientConfig.timeoutMs ?? 15_000,
    });
    return {
      ok: true,
      keyId,
      provider: "google-ai-studio",
      model,
      latencyMs: Math.max(0, Date.now() - startedAt),
      jsonSchemaSupported: true,
    };
  } catch (err) {
    const httpErr = err instanceof AdapterHttpError ? err : toAdapterHttpError(err, {});
    return {
      ok: false,
      keyId,
      provider: "google-ai-studio",
      model,
      latencyMs: Math.max(0, Date.now() - startedAt),
      jsonSchemaSupported: false,
      httpStatus: httpErr.status,
      error: httpErr.message,
    };
  }
}
