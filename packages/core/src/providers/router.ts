import { z } from "zod";
import type {
  FailoverEvent,
  FailoverReason,
  ProviderKeyEntry,
  RoleTag,
  TokenBucketState,
} from "../schemas/index.js";
import {
  callGeminiInteraction,
  embedWithGemini,
  probeGeminiKey,
} from "./gemini-adapter.js";
import {
  callOpenAICompat,
  embedWithOpenAICompat,
  probeOpenAICompatKey,
} from "./openai-compat-adapter.js";
import { getProviderCatalogEntry } from "./registry.js";
import {
  AdapterHttpError,
  AllKeysExhaustedError,
  type EmbedResult,
  type FetchLike,
  type KeyPoolRouterConfig,
  type LlmAdapterSuccess,
  type LlmCallInput,
  type ProbeResult,
  type RouterCallOptions,
  type RouterStructuredResult,
  type RouterTextResult,
} from "./types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_RETRY_AFTER_MS = 30_000;
const MAX_SERVER_RETRIES_PER_KEY = 2;
const RETRY_BASE_DELAYS_MS = [1000, 2000] as const;

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.ceil(Math.max(0, chars) / 4) * 1.15);
}

export function estimateTokensFromText(text: string): number {
  return estimateTokensFromChars(text.length);
}

export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnightMs(nowMs: number): number {
  return Math.floor(nowMs / DAY_MS) * DAY_MS + DAY_MS;
}

export function parseRetryAfterMs(
  headerValue?: string | null,
  nowMs = Date.now(),
): number {
  if (!headerValue) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return DEFAULT_RETRY_AFTER_MS;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }

  return DEFAULT_RETRY_AFTER_MS;
}

export function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```$/);
  if (fencedMatch && typeof fencedMatch[1] === "string") {
    return fencedMatch[1].trim();
  }
  // Also handle inline prefix/suffix fences when surrounded by short prose
  const innerFence = trimmed.match(/```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```/);
  if (innerFence && typeof innerFence[1] === "string") {
    return innerFence[1].trim();
  }
  return trimmed;
}

function tryParseAndValidate<TSchema extends z.ZodType>(
  rawText: string,
  schema: TSchema,
):
  | { ok: true; data: z.infer<TSchema> }
  | { ok: false; errors: string[] } {
  const cleaned = stripMarkdownCodeFences(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `JSON parse error: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const result = schema.safeParse(parsed);
  if (result.success) {
    return { ok: true, data: result.data };
  }

  const errors = result.error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${path}: ${issue.message}`;
  });
  return { ok: false, errors };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class KeyPoolRouter {
  private readonly keys: ProviderKeyEntry[];
  private readonly buckets = new Map<string, TokenBucketState>();
  private readonly failoverLog: FailoverEvent[] = [];
  private readonly proxyBaseUrl?: string;
  private readonly fetchImpl?: FetchLike;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly onFailover?: (event: FailoverEvent) => void;
  private readonly onStateChange?: (
    keys: ProviderKeyEntry[],
    buckets: TokenBucketState[],
  ) => void;

  constructor(config: KeyPoolRouterConfig) {
    this.keys = config.keys.map((k) => ({ ...k }));
    this.proxyBaseUrl = config.proxyBaseUrl;
    this.fetchImpl = config.fetchImpl;
    this.nowMs = config.nowMs ?? (() => Date.now());
    this.sleepMs = config.sleepMs ?? defaultSleep;
    this.random = config.random ?? (() => Math.random());
    this.onFailover = config.onFailover;
    this.onStateChange = config.onStateChange;

    const now = this.nowMs();
    for (const bucket of config.initialBuckets ?? []) {
      this.buckets.set(bucket.keyId, { ...bucket });
    }
    for (const key of this.keys) {
      if (!this.buckets.has(key.id)) {
        this.buckets.set(key.id, this.createEmptyBucket(key.id, now));
      }
    }
  }

  getKeys(): ProviderKeyEntry[] {
    return this.keys.map((k) => ({ ...k }));
  }

  getBucketStates(): TokenBucketState[] {
    return Array.from(this.buckets.values(), (b) => ({ ...b }));
  }

  getFailoverEvents(): FailoverEvent[] {
    return [...this.failoverLog];
  }

  getEarliestCooldownUntilMs(): number | undefined {
    const now = this.nowMs();
    let earliest: number | undefined;

    for (const key of this.keys) {
      if (!key.enabled || key.circuitState === "DISABLED_AUTH") {
        continue;
      }

      const bucket = this.ensureBucketFresh(key.id, now);
      let candidateReset: number | undefined;

      if (key.circuitState === "COOLDOWN" && key.cooldownUntil !== undefined) {
        if (key.cooldownUntil > now) {
          candidateReset = key.cooldownUntil;
        }
      } else if (bucket.requestsToday >= key.limits.rpd) {
        candidateReset = nextUtcMidnightMs(now);
      } else if (
        bucket.requestsInMinute >= key.limits.rpm ||
        bucket.tokensInMinute >= key.limits.tpm
      ) {
        candidateReset = bucket.minuteWindowStartMs + MINUTE_MS;
      }

      if (
        candidateReset !== undefined &&
        (earliest === undefined || candidateReset < earliest)
      ) {
        earliest = candidateReset;
      }
    }

    return earliest;
  }

  private createEmptyBucket(keyId: string, now: number): TokenBucketState {
    return {
      keyId,
      minuteWindowStartMs: now,
      requestsInMinute: 0,
      tokensInMinute: 0,
      dayKeyUtc: utcDayKey(now),
      requestsToday: 0,
      tokensToday: 0,
    };
  }

  private ensureBucketFresh(keyId: string, now: number): TokenBucketState {
    let bucket = this.buckets.get(keyId);
    if (!bucket) {
      bucket = this.createEmptyBucket(keyId, now);
      this.buckets.set(keyId, bucket);
      return bucket;
    }

    if (now - bucket.minuteWindowStartMs >= MINUTE_MS) {
      bucket.minuteWindowStartMs = now;
      bucket.requestsInMinute = 0;
      bucket.tokensInMinute = 0;
    }

    const currentDay = utcDayKey(now);
    if (bucket.dayKeyUtc !== currentDay) {
      bucket.dayKeyUtc = currentDay;
      bucket.requestsToday = 0;
      bucket.tokensToday = 0;
    }

    return bucket;
  }

  private refreshKeyCircuit(key: ProviderKeyEntry, now: number): void {
    if (
      key.circuitState === "COOLDOWN" &&
      (key.cooldownUntil === undefined || key.cooldownUntil <= now)
    ) {
      key.circuitState = "HEALTHY";
      key.cooldownUntil = undefined;
      const bucket = this.buckets.get(key.id);
      if (bucket) {
        bucket.cooldownUntilMs = undefined;
      }
    }
  }

  private canDispatchKey(
    key: ProviderKeyEntry,
    estTokens: number,
    now: number,
    checkContextWindow = true,
  ): boolean {
    if (!key.enabled) {
      return false;
    }
    this.refreshKeyCircuit(key, now);
    if (key.circuitState !== "HEALTHY") {
      return false;
    }
    if (
      checkContextWindow &&
      estTokens > key.capabilities.maxContextTokens * 0.85
    ) {
      return false;
    }

    const bucket = this.ensureBucketFresh(key.id, now);
    if (bucket.requestsInMinute + 1 > key.limits.rpm) {
      return false;
    }
    if (bucket.tokensInMinute + estTokens > key.limits.tpm) {
      return false;
    }
    if (bucket.requestsToday + 1 > key.limits.rpd) {
      return false;
    }
    return true;
  }

  private recordBucketDispatch(
    keyId: string,
    estTokens: number,
    now: number,
  ): TokenBucketState {
    const bucket = this.ensureBucketFresh(keyId, now);
    bucket.requestsInMinute += 1;
    bucket.tokensInMinute += estTokens;
    bucket.requestsToday += 1;
    bucket.tokensToday += estTokens;
    return bucket;
  }

  private selectCandidates(
    role: RoleTag,
    contextTokens: number,
    excludedKeyIds: ReadonlySet<string>,
  ): ProviderKeyEntry[] {
    const now = this.nowMs();
    const roleMatches: ProviderKeyEntry[] = [];
    const fallbacks: ProviderKeyEntry[] = [];

    for (const key of this.keys) {
      if (excludedKeyIds.has(key.id)) {
        continue;
      }
      if (!this.canDispatchKey(key, contextTokens, now, true)) {
        continue;
      }

      if (key.roleTags.includes(role)) {
        roleMatches.push(key);
      } else {
        fallbacks.push(key);
      }
    }

    roleMatches.sort((a, b) => a.priority - b.priority);
    fallbacks.sort((a, b) => a.priority - b.priority);
    return [...roleMatches, ...fallbacks];
  }

  private selectEmbedCandidates(
    estTokens: number,
    excludedKeyIds: ReadonlySet<string>,
    preferredKeyId?: string,
  ): ProviderKeyEntry[] {
    const now = this.nowMs();
    const eligible: ProviderKeyEntry[] = [];

    for (const key of this.keys) {
      if (excludedKeyIds.has(key.id)) {
        continue;
      }
      if (!this.canDispatchKey(key, estTokens, now, false)) {
        continue;
      }
      eligible.push(key);
    }

    eligible.sort((a, b) => {
      if (preferredKeyId) {
        if (a.id === preferredKeyId) return -1;
        if (b.id === preferredKeyId) return 1;
      }
      return a.priority - b.priority;
    });

    return eligible;
  }

  private emitStateChange(): void {
    this.onStateChange?.(this.getKeys(), this.getBucketStates());
  }

  private recordFailover(
    event: FailoverEvent,
    localEvents: FailoverEvent[],
  ): void {
    this.failoverLog.push(event);
    localEvents.push(event);
    this.onFailover?.(event);
  }

  private resolveAdapterType(key: ProviderKeyEntry): "gemini" | "openai-compat" {
    const entry = getProviderCatalogEntry(key.provider);
    if (entry) return entry.adapter;
    return key.provider === "google-ai-studio" ? "gemini" : "openai-compat";
  }

  private resolveBaseUrl(key: ProviderKeyEntry): string {
    if (key.baseUrl) return key.baseUrl;
    const entry = getProviderCatalogEntry(key.provider);
    return entry?.defaultBaseUrl ?? "https://api.openai.com/v1";
  }

  private shouldUseProxy(key: ProviderKeyEntry): boolean {
    if (!this.proxyBaseUrl) return false;
    if (key.useProxy !== undefined) return key.useProxy;
    const entry = getProviderCatalogEntry(key.provider);
    return entry?.requiresProxyByDefault ?? false;
  }

  private async dispatchSingleAttempt(
    key: ProviderKeyEntry,
    input: LlmCallInput,
  ): Promise<LlmAdapterSuccess> {
    const adapter = this.resolveAdapterType(key);
    const useProxy = this.shouldUseProxy(key);

    if (adapter === "gemini") {
      return callGeminiInteraction(
        {
          apiKey: key.apiKey,
          baseUrl: key.baseUrl,
          proxyBaseUrl: this.proxyBaseUrl,
          useProxy,
          fetchImpl: this.fetchImpl,
          timeoutMs: input.timeoutMs,
        },
        key.model,
        input,
      );
    }

    return callOpenAICompat(
      {
        provider: key.provider,
        apiKey: key.apiKey,
        baseUrl: this.resolveBaseUrl(key),
        proxyBaseUrl: this.proxyBaseUrl,
        useProxy,
        supportsJsonSchema: key.capabilities.jsonSchema,
        fetchImpl: this.fetchImpl,
        timeoutMs: input.timeoutMs,
      },
      key.model,
      input,
    );
  }

  private computeBackoffMs(retryIndex: number): number {
    const base = RETRY_BASE_DELAYS_MS[retryIndex] ?? 2000;
    const jitter = Math.floor(this.random() * 250);
    return base + jitter;
  }

  private async handleAttemptFailure(params: {
    activeKey: ProviderKeyEntry;
    bucket: TokenBucketState;
    err: unknown;
    role: RoleTag;
    serverRetryCount: number;
    selectNextKey: () => ProviderKeyEntry | undefined;
    localEvents: FailoverEvent[];
    abortedByCaller?: boolean;
  }): Promise<"RETRY_SAME_KEY" | "FAILOVER"> {
    const {
      activeKey,
      bucket,
      err,
      role,
      serverRetryCount,
      selectNextKey,
      localEvents,
      abortedByCaller,
    } = params;

    const httpErr =
      err instanceof AdapterHttpError
        ? err
        : new AdapterHttpError(
            err instanceof Error ? err.message : String(err),
            {
              status:
                err instanceof Error &&
                (err.name === "TimeoutError" ||
                  /timeout|timed out/i.test(err.message))
                  ? 504
                  : 503,
              isTimeout:
                err instanceof Error &&
                (err.name === "AbortError" ||
                  err.name === "TimeoutError" ||
                  /timeout|timed out/i.test(err.message)),
              cause: err,
            },
          );

    if (abortedByCaller) {
      this.emitStateChange();
      throw httpErr;
    }

    const errorNow = this.nowMs();

    if (httpErr.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        httpErr.retryAfterHeader,
        errorNow,
      );
      activeKey.circuitState = "COOLDOWN";
      activeKey.cooldownUntil = errorNow + retryAfterMs;
      bucket.cooldownUntilMs = activeKey.cooldownUntil;

      const nextKey = selectNextKey();
      this.recordFailover(
        {
          timestamp: new Date(errorNow).toISOString(),
          fromKeyId: activeKey.id,
          toKeyId: nextKey?.id,
          reason: "RATE_LIMIT_429",
          httpStatus: 429,
          retryAfterMs,
          role,
        },
        localEvents,
      );
      this.emitStateChange();
      return "FAILOVER";
    }

    if (httpErr.status === 401 || httpErr.status === 403) {
      activeKey.circuitState = "DISABLED_AUTH";
      const nextKey = selectNextKey();
      this.recordFailover(
        {
          timestamp: new Date(errorNow).toISOString(),
          fromKeyId: activeKey.id,
          toKeyId: nextKey?.id,
          reason: "AUTH_ERROR_401",
          httpStatus: httpErr.status,
          role,
        },
        localEvents,
      );
      this.emitStateChange();
      return "FAILOVER";
    }

    const isRetriableServerOrTimeout =
      httpErr.isTimeout ||
      httpErr.status === 408 ||
      httpErr.status === 500 ||
      httpErr.status === 502 ||
      httpErr.status === 503 ||
      httpErr.status === 504 ||
      httpErr.status === 538;

    if (isRetriableServerOrTimeout) {
      if (serverRetryCount < MAX_SERVER_RETRIES_PER_KEY) {
        const delayMs = this.computeBackoffMs(serverRetryCount);
        await this.sleepMs(delayMs);
        return "RETRY_SAME_KEY";
      }

      const reason: FailoverReason = httpErr.isTimeout
        ? "TIMEOUT"
        : "SERVER_ERROR_5XX";
      const nextKey = selectNextKey();
      this.recordFailover(
        {
          timestamp: new Date(errorNow).toISOString(),
          fromKeyId: activeKey.id,
          toKeyId: nextKey?.id,
          reason,
          httpStatus: httpErr.status,
          role,
        },
        localEvents,
      );
      this.emitStateChange();
      return "FAILOVER";
    }

    // Non-retriable 4xx error (e.g. 400 Invalid Argument)
    this.emitStateChange();
    throw httpErr;
  }

  private async callWithFailover(
    options: RouterCallOptions,
    extra: {
      outputSchema?: z.ZodType;
      jsonSchema?: Record<string, unknown>;
    },
    localEvents: FailoverEvent[],
  ): Promise<{
    adapterResult: LlmAdapterSuccess;
    key: ProviderKeyEntry;
    latencyMs: number;
  }> {
    const estimatedInputTokens =
      options.estimatedContextTokens ??
      estimateTokensFromText(
        `${options.systemInstruction ?? ""}\n${options.prompt}`,
      );

    const triedKeyIds = new Set<string>();

    while (true) {
      const candidates = this.selectCandidates(
        options.role,
        estimatedInputTokens,
        triedKeyIds,
      );
      const activeKey = candidates[0];

      if (!activeKey) {
        const earliest = this.getEarliestCooldownUntilMs();
        this.emitStateChange();
        throw new AllKeysExhaustedError(earliest, localEvents);
      }

      triedKeyIds.add(activeKey.id);
      const attemptInput: LlmCallInput = {
        prompt: options.prompt,
        systemInstruction: options.systemInstruction,
        images: options.images,
        thinkingLevel: options.thinkingLevel,
        maxOutputTokens: options.maxOutputTokens,
        temperature: options.temperature,
        enableSearchGrounding: options.enableSearchGrounding,
        outputSchema: extra.outputSchema,
        jsonSchema: extra.jsonSchema,
        stream: options.stream,
        onTextDelta: options.onTextDelta,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      };

      let serverRetryCount = 0;

      while (true) {
        const now = this.nowMs();
        const bucket = this.recordBucketDispatch(
          activeKey.id,
          estimatedInputTokens,
          now,
        );

        const callStartedAt = this.nowMs();
        try {
          const adapterResult = await this.dispatchSingleAttempt(
            activeKey,
            attemptInput,
          );
          const actualTotal =
            adapterResult.inputTokens + adapterResult.outputTokens;
          const delta = Math.max(0, actualTotal - estimatedInputTokens);
          bucket.tokensInMinute += delta;
          bucket.tokensToday += delta;
          this.emitStateChange();

          return {
            adapterResult,
            key: activeKey,
            latencyMs: Math.max(0, this.nowMs() - callStartedAt),
          };
        } catch (err) {
          const action = await this.handleAttemptFailure({
            activeKey,
            bucket,
            err,
            role: options.role,
            serverRetryCount,
            selectNextKey: () =>
              this.selectCandidates(
                options.role,
                estimatedInputTokens,
                triedKeyIds,
              )[0],
            localEvents,
            abortedByCaller: options.signal?.aborted,
          });
          if (action === "RETRY_SAME_KEY") {
            serverRetryCount += 1;
            continue;
          }
          break;
        }
      }
    }
  }

  async generateText(options: RouterCallOptions): Promise<RouterTextResult> {
    const localEvents: FailoverEvent[] = [];
    const { adapterResult, key, latencyMs } = await this.callWithFailover(
      options,
      {},
      localEvents,
    );

    return {
      text: adapterResult.text,
      keyId: key.id,
      provider: key.provider,
      model: key.model,
      inputTokens: adapterResult.inputTokens,
      outputTokens: adapterResult.outputTokens,
      latencyMs,
      groundingUrls: adapterResult.groundingUrls,
      failoverEvents: localEvents,
    };
  }

  async generateStructured<TSchema extends z.ZodType>(
    options: RouterCallOptions & {
      outputSchema: TSchema;
      jsonSchema?: Record<string, unknown>;
    },
  ): Promise<RouterStructuredResult<z.infer<TSchema>>> {
    const localEvents: FailoverEvent[] = [];
    const initial = await this.callWithFailover(
      options,
      {
        outputSchema: options.outputSchema,
        jsonSchema: options.jsonSchema,
      },
      localEvents,
    );

    const firstAttempt = tryParseAndValidate(
      initial.adapterResult.text,
      options.outputSchema,
    );
    if (firstAttempt.ok) {
      return {
        ok: true,
        data: firstAttempt.data,
        rawText: initial.adapterResult.text,
        keyId: initial.key.id,
        provider: initial.key.provider,
        model: initial.key.model,
        inputTokens: initial.adapterResult.inputTokens,
        outputTokens: initial.adapterResult.outputTokens,
        latencyMs: initial.latencyMs,
        groundingUrls: initial.adapterResult.groundingUrls,
        repairAttempted: false,
        failoverEvents: localEvents,
      };
    }

    // Malformed JSON -> run 1 automatic repair pass via a "fast" key
    const schemaJson =
      options.jsonSchema ??
      (z.toJSONSchema(options.outputSchema, {
        unrepresentable: "any",
      }) as Record<string, unknown>);

    const repairPrompt = [
      "Repair the following malformed JSON output so that it strictly conforms to the target JSON schema.",
      "Return ONLY valid JSON with no markdown fences or commentary.",
      "",
      "Validation / Parse Errors:",
      ...firstAttempt.errors.map((e) => `- ${e}`),
      "",
      "Target JSON Schema:",
      JSON.stringify(schemaJson),
      "",
      "Original Output:",
      initial.adapterResult.text,
    ].join("\n");

    const fastCandidates = this.selectCandidates(
      "fast",
      estimateTokensFromText(repairPrompt),
      new Set(),
    );
    const preferredRepairKey = fastCandidates[0];

    this.recordFailover(
      {
        timestamp: new Date(this.nowMs()).toISOString(),
        fromKeyId: initial.key.id,
        toKeyId: preferredRepairKey?.id,
        reason: "MALFORMED_JSON",
        role: "fast",
      },
      localEvents,
    );

    if (!preferredRepairKey) {
      return {
        ok: false,
        kind: "JSON_REPAIR_FAILED",
        rawText: initial.adapterResult.text,
        extractedMarkdownFallback: stripMarkdownCodeFences(
          initial.adapterResult.text,
        ),
        errors: firstAttempt.errors,
        warning:
          "Structured JSON output was invalid and no healthy fast key was available for repair.",
        keyId: initial.key.id,
        provider: initial.key.provider,
        model: initial.key.model,
        inputTokens: initial.adapterResult.inputTokens,
        outputTokens: initial.adapterResult.outputTokens,
        latencyMs: initial.latencyMs,
        repairAttempted: false,
        failoverEvents: localEvents,
      };
    }

    try {
      const repairCall = await this.callWithFailover(
        {
          role: "fast",
          prompt: repairPrompt,
          systemInstruction:
            "You are a strict JSON repair assistant. Output only valid JSON matching the schema.",
          temperature: 0,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
        },
        {
          outputSchema: options.outputSchema,
          jsonSchema: schemaJson,
        },
        localEvents,
      );

      const repairedCheck = tryParseAndValidate(
        repairCall.adapterResult.text,
        options.outputSchema,
      );
      if (repairedCheck.ok) {
        return {
          ok: true,
          data: repairedCheck.data,
          rawText: repairCall.adapterResult.text,
          keyId: repairCall.key.id,
          provider: repairCall.key.provider,
          model: repairCall.key.model,
          inputTokens:
            initial.adapterResult.inputTokens +
            repairCall.adapterResult.inputTokens,
          outputTokens:
            initial.adapterResult.outputTokens +
            repairCall.adapterResult.outputTokens,
          latencyMs: initial.latencyMs + repairCall.latencyMs,
          groundingUrls: initial.adapterResult.groundingUrls,
          repairAttempted: true,
          failoverEvents: localEvents,
        };
      }

      return {
        ok: false,
        kind: "JSON_REPAIR_FAILED",
        rawText: repairCall.adapterResult.text,
        extractedMarkdownFallback: stripMarkdownCodeFences(
          initial.adapterResult.text,
        ),
        errors: [...firstAttempt.errors, ...repairedCheck.errors],
        warning:
          "Structured JSON output remained invalid after 1 automatic repair pass; returning raw Markdown fallback.",
        keyId: repairCall.key.id,
        provider: repairCall.key.provider,
        model: repairCall.key.model,
        inputTokens:
          initial.adapterResult.inputTokens +
          repairCall.adapterResult.inputTokens,
        outputTokens:
          initial.adapterResult.outputTokens +
          repairCall.adapterResult.outputTokens,
        latencyMs: initial.latencyMs + repairCall.latencyMs,
        repairAttempted: true,
        failoverEvents: localEvents,
      };
    } catch (repairErr) {
      if (repairErr instanceof AllKeysExhaustedError) {
        throw repairErr;
      }
      return {
        ok: false,
        kind: "JSON_REPAIR_FAILED",
        rawText: initial.adapterResult.text,
        extractedMarkdownFallback: stripMarkdownCodeFences(
          initial.adapterResult.text,
        ),
        errors: [
          ...firstAttempt.errors,
          repairErr instanceof Error ? repairErr.message : String(repairErr),
        ],
        warning:
          "Automatic JSON repair pass failed; returning raw Markdown fallback.",
        keyId: initial.key.id,
        provider: initial.key.provider,
        model: initial.key.model,
        inputTokens: initial.adapterResult.inputTokens,
        outputTokens: initial.adapterResult.outputTokens,
        latencyMs: initial.latencyMs,
        repairAttempted: true,
        failoverEvents: localEvents,
      };
    }
  }

  async embed(
    texts: string[],
    opts?: {
      preferredKeyId?: string;
      modelOverride?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<EmbedResult> {
    const totalChars = texts.reduce((acc, t) => acc + t.length, 0);
    const estTokens = estimateTokensFromChars(totalChars);
    const localEvents: FailoverEvent[] = [];
    const triedKeyIds = new Set<string>();

    while (true) {
      const candidates = this.selectEmbedCandidates(
        estTokens,
        triedKeyIds,
        opts?.preferredKeyId,
      );
      const activeKey = candidates[0];

      if (!activeKey) {
        const earliest = this.getEarliestCooldownUntilMs();
        this.emitStateChange();
        throw new AllKeysExhaustedError(earliest, localEvents);
      }

      triedKeyIds.add(activeKey.id);
      const adapter = this.resolveAdapterType(activeKey);
      const useProxy = this.shouldUseProxy(activeKey);
      const embedModel =
        opts?.modelOverride ??
        (adapter === "gemini"
          ? "gemini-embedding-001"
          : activeKey.provider === "ollama"
            ? "nomic-embed-text"
            : activeKey.model);

      let serverRetryCount = 0;

      while (true) {
        const now = this.nowMs();
        const bucket = this.recordBucketDispatch(activeKey.id, estTokens, now);
        const callStartedAt = this.nowMs();

        try {
          const embeddings =
            adapter === "gemini"
              ? await embedWithGemini(
                  {
                    apiKey: activeKey.apiKey,
                    baseUrl: activeKey.baseUrl,
                    proxyBaseUrl: this.proxyBaseUrl,
                    useProxy,
                    fetchImpl: this.fetchImpl,
                    timeoutMs: opts?.timeoutMs,
                  },
                  embedModel,
                  texts,
                  opts?.signal,
                )
              : await embedWithOpenAICompat(
                  {
                    provider: activeKey.provider,
                    apiKey: activeKey.apiKey,
                    baseUrl: this.resolveBaseUrl(activeKey),
                    proxyBaseUrl: this.proxyBaseUrl,
                    useProxy,
                    fetchImpl: this.fetchImpl,
                    timeoutMs: opts?.timeoutMs,
                  },
                  embedModel,
                  texts,
                  opts?.signal,
                );
          this.emitStateChange();
          return {
            embeddings,
            keyId: activeKey.id,
            provider: activeKey.provider,
            model: embedModel,
            latencyMs: Math.max(0, this.nowMs() - callStartedAt),
            failoverEvents: localEvents,
          };
        } catch (err) {
          const role = activeKey.roleTags[0] ?? "fast";
          const action = await this.handleAttemptFailure({
            activeKey,
            bucket,
            err,
            role,
            serverRetryCount,
            selectNextKey: () =>
              this.selectEmbedCandidates(
                estTokens,
                triedKeyIds,
                opts?.preferredKeyId,
              )[0],
            localEvents,
            abortedByCaller: opts?.signal?.aborted,
          });
          if (action === "RETRY_SAME_KEY") {
            serverRetryCount += 1;
            continue;
          }
          break;
        }
      }
    }
  }

  async probeKey(key: ProviderKeyEntry): Promise<ProbeResult> {
    const adapter = this.resolveAdapterType(key);
    const useProxy = this.shouldUseProxy(key);
    const result =
      adapter === "gemini"
        ? await probeGeminiKey(
            {
              apiKey: key.apiKey,
              baseUrl: key.baseUrl,
              proxyBaseUrl: this.proxyBaseUrl,
              useProxy,
              fetchImpl: this.fetchImpl,
            },
            key.model,
            key.id,
          )
        : await probeOpenAICompatKey(
            {
              provider: key.provider,
              apiKey: key.apiKey,
              baseUrl: this.resolveBaseUrl(key),
              proxyBaseUrl: this.proxyBaseUrl,
              useProxy,
              supportsJsonSchema: key.capabilities.jsonSchema,
              fetchImpl: this.fetchImpl,
            },
            key.model,
            key.id,
          );

    const target = this.keys.find((k) => k.id === key.id);
    if (target) {
      target.lastProbeAt = new Date(this.nowMs()).toISOString();
      target.lastProbeLatencyMs = result.latencyMs;
      if (result.ok) {
        target.circuitState = "HEALTHY";
        target.cooldownUntil = undefined;
      } else if (result.httpStatus === 401 || result.httpStatus === 403) {
        target.circuitState = "DISABLED_AUTH";
      }
      this.emitStateChange();
    }

    return result;
  }
}
