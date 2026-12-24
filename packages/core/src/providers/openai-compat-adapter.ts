import { z } from "zod";
import type { ProviderId } from "../schemas/index.js";
import {
  AdapterHttpError,
  type FetchLike,
  type LlmAdapterSuccess,
  type LlmCallInput,
  type ProbeResult,
} from "./types.js";

export interface OpenAICompatClientConfig {
  provider: ProviderId;
  apiKey: string;
  baseUrl: string;
  proxyBaseUrl?: string;
  useProxy?: boolean;
  supportsJsonSchema?: boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  refererUrl?: string;
  appTitle?: string;
}

function buildTargetRequest(
  config: OpenAICompatClientConfig,
  endpointPath: "/chat/completions" | "/embeddings",
): { url: string; headers: Record<string, string> } {
  const cleanBase = config.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  if (config.apiKey.trim().length > 0) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }

  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] =
      config.refererUrl ?? "https://opendeepreview.local";
    headers["X-Title"] = config.appTitle ?? "OpenDeepReview";
  }

  if (config.useProxy && config.proxyBaseUrl) {
    const cleanProxy = config.proxyBaseUrl.replace(/\/+$/, "");
    headers["X-Target-URL"] = cleanBase;
    return {
      url: `${cleanProxy}/v1/proxy/llm${endpointPath}`,
      headers,
    };
  }

  return {
    url: `${cleanBase}${endpointPath}`,
    headers,
  };
}

function buildAbortSignal(
  externalSignal?: AbortSignal,
  timeoutMs?: number,
): { signal?: AbortSignal; cleanup: () => void } {
  if (!externalSignal && timeoutMs === undefined) {
    return { signal: undefined, cleanup: () => {} };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error("Aborted"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

async function parseOpenAISseStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta?: (delta: string) => void,
): Promise<{
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) return;
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") return;

    try {
      const parsed = JSON.parse(payload) as {
        choices?: Array<{
          delta?: { content?: string | null };
          message?: { content?: string | null };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
        };
      };
      const deltaText =
        parsed.choices?.[0]?.delta?.content ??
        parsed.choices?.[0]?.message?.content ??
        "";
      if (typeof deltaText === "string" && deltaText.length > 0) {
        fullText += deltaText;
        onTextDelta?.(deltaText);
      }
      if (parsed.usage) {
        if (typeof parsed.usage.prompt_tokens === "number") {
          inputTokens = parsed.usage.prompt_tokens;
        }
        if (typeof parsed.usage.completion_tokens === "number") {
          outputTokens = parsed.usage.completion_tokens;
        }
      }
    } catch {
      // Ignore partial or non-JSON SSE keepalive events
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  if (buffer.trim().length > 0) {
    processLine(buffer);
  }

  return { text: fullText, inputTokens, outputTokens };
}

function buildMessages(input: LlmCallInput): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (input.systemInstruction) {
    messages.push({ role: "system", content: input.systemInstruction });
  }

  if (input.images && input.images.length > 0) {
    const contentParts: Array<Record<string, unknown>> = [
      ...input.images.map((img) => ({
        type: "image_url",
        image_url: {
          url: `data:${img.mimeType};base64,${img.base64Data}`,
        },
      })),
      { type: "text", text: input.prompt },
    ];
    messages.push({ role: "user", content: contentParts });
  } else {
    messages.push({ role: "user", content: input.prompt });
  }

  return messages;
}

export async function callOpenAICompat(
  config: OpenAICompatClientConfig,
  model: string,
  input: LlmCallInput,
): Promise<LlmAdapterSuccess> {
  const fetchImpl: FetchLike = config.fetchImpl ?? globalThis.fetch;
  const { url, headers } = buildTargetRequest(config, "/chat/completions");

  const schemaObj =
    input.jsonSchema ??
    (input.outputSchema
      ? (z.toJSONSchema(input.outputSchema, {
          unrepresentable: "any",
        }) as Record<string, unknown>)
      : undefined);

  const body: Record<string, unknown> = {
    model,
    messages: buildMessages(input),
    ...(input.maxOutputTokens !== undefined
      ? { max_tokens: input.maxOutputTokens }
      : {}),
    ...(input.temperature !== undefined
      ? { temperature: input.temperature }
      : {}),
    ...(input.stream ? { stream: true } : {}),
  };

  if (schemaObj) {
    if (config.supportsJsonSchema !== false) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema: schemaObj,
        },
      };
    } else {
      body.response_format = { type: "json_object" };
    }
  }

  const { signal, cleanup } = buildAbortSignal(
    input.signal,
    input.timeoutMs ?? config.timeoutMs,
  );

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      const isTimeout =
        (err instanceof Error &&
          (err.name === "AbortError" ||
            err.name === "TimeoutError" ||
            /timeout|timed out/i.test(err.message))) ||
        Boolean(signal?.aborted);
      throw new AdapterHttpError(
        err instanceof Error ? err.message : String(err),
        {
          status: isTimeout ? 504 : 503,
          isTimeout,
          cause: err,
        },
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const retryAfterHeader =
        response.headers.get("retry-after") ?? undefined;
      throw new AdapterHttpError(
        `OpenAI-compatible API error ${response.status}: ${errText || response.statusText}`,
        {
          status: response.status,
          retryAfterHeader,
        },
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (
      (input.stream || contentType.includes("text/event-stream")) &&
      response.body
    ) {
      const streamed = await parseOpenAISseStream(
        response.body,
        input.onTextDelta,
      );
      return {
        text: streamed.text,
        inputTokens:
          streamed.inputTokens ?? Math.ceil(input.prompt.length / 4),
        outputTokens:
          streamed.outputTokens ?? Math.ceil(streamed.text.length / 4),
        groundingUrls: [],
      };
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }> | null;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
      };
    };

    const rawContent = data.choices?.[0]?.message?.content;
    let text = "";
    if (typeof rawContent === "string") {
      text = rawContent;
    } else if (Array.isArray(rawContent)) {
      text = rawContent
        .filter((part) => typeof part?.text === "string")
        .map((part) => part.text as string)
        .join("");
    }

    return {
      text,
      inputTokens:
        data.usage?.prompt_tokens ?? Math.ceil(input.prompt.length / 4),
      outputTokens:
        data.usage?.completion_tokens ?? Math.ceil(text.length / 4),
      groundingUrls: [],
      rawResponse: data,
    };
  } finally {
    cleanup();
  }
}

export async function embedWithOpenAICompat(
  config: OpenAICompatClientConfig,
  model: string,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  const fetchImpl: FetchLike = config.fetchImpl ?? globalThis.fetch;
  const { url, headers } = buildTargetRequest(config, "/embeddings");
  const { signal: combinedSignal, cleanup } = buildAbortSignal(
    signal,
    config.timeoutMs,
  );

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, input: texts }),
        ...(combinedSignal ? { signal: combinedSignal } : {}),
      });
    } catch (err) {
      const isTimeout =
        (err instanceof Error &&
          (err.name === "AbortError" ||
            err.name === "TimeoutError" ||
            /timeout|timed out/i.test(err.message))) ||
        Boolean(combinedSignal?.aborted);
      throw new AdapterHttpError(
        err instanceof Error ? err.message : String(err),
        { status: isTimeout ? 504 : 503, isTimeout, cause: err },
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new AdapterHttpError(
        `OpenAI-compatible embeddings error ${response.status}: ${errText || response.statusText}`,
        {
          status: response.status,
          retryAfterHeader: response.headers.get("retry-after") ?? undefined,
        },
      );
    }

    const data = (await response.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
    };

    const sorted = [...(data.data ?? [])].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0),
    );
    return sorted.map((item) => item.embedding ?? []);
  } finally {
    cleanup();
  }
}

export async function probeOpenAICompatKey(
  config: OpenAICompatClientConfig,
  model: string,
  keyId?: string,
): Promise<ProbeResult> {
  const startedAt = Date.now();
  try {
    await callOpenAICompat(
      { ...config, timeoutMs: config.timeoutMs ?? 15_000 },
      model,
      {
        prompt: "Reply with OK.",
        maxOutputTokens: 1,
        temperature: 0,
      },
    );
    return {
      ok: true,
      keyId,
      provider: config.provider,
      model,
      latencyMs: Math.max(0, Date.now() - startedAt),
      jsonSchemaSupported: config.supportsJsonSchema ?? true,
    };
  } catch (err) {
    const httpErr =
      err instanceof AdapterHttpError
        ? err
        : new AdapterHttpError(
            err instanceof Error ? err.message : String(err),
            { status: 503 },
          );
    return {
      ok: false,
      keyId,
      provider: config.provider,
      model,
      latencyMs: Math.max(0, Date.now() - startedAt),
      jsonSchemaSupported: false,
      httpStatus: httpErr.status,
      error: httpErr.message,
    };
  }
}
