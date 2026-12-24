import { z } from "zod";
import type {
  FailoverEvent,
  ProviderKeyEntry,
  RoleTag,
  TokenBucketState,
} from "../schemas/index.js";

export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface JsonSchemaSpec {
  schema?: Record<string, unknown>;
  zodSchema?: z.ZodType;
  name?: string;
}

export interface LlmMessageImage {
  mimeType: string;
  base64Data: string;
}

export interface LlmCallInput {
  prompt: string;
  systemInstruction?: string;
  images?: LlmMessageImage[];
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  temperature?: number;
  enableSearchGrounding?: boolean;
  outputSchema?: z.ZodType;
  jsonSchema?: Record<string, unknown>;
  stream?: boolean;
  onTextDelta?: (delta: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface LlmAdapterSuccess {
  text: string;
  inputTokens: number;
  outputTokens: number;
  groundingUrls: string[];
  rawResponse?: unknown;
}

export interface RouterCallOptions {
  role: RoleTag;
  prompt: string;
  systemInstruction?: string;
  images?: LlmMessageImage[];
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  temperature?: number;
  enableSearchGrounding?: boolean;
  estimatedContextTokens?: number;
  stream?: boolean;
  onTextDelta?: (delta: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RouterStructuredSuccess<T> {
  ok: true;
  data: T;
  rawText: string;
  keyId: string;
  provider: ProviderKeyEntry["provider"];
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  groundingUrls: string[];
  repairAttempted: boolean;
  failoverEvents: FailoverEvent[];
}

export interface JsonRepairFailure {
  ok: false;
  kind: "JSON_REPAIR_FAILED";
  rawText: string;
  extractedMarkdownFallback: string;
  errors: string[];
  warning: string;
  keyId: string;
  provider: ProviderKeyEntry["provider"];
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  repairAttempted: boolean;
  failoverEvents: FailoverEvent[];
}

export type RouterStructuredResult<T> =
  | RouterStructuredSuccess<T>
  | JsonRepairFailure;

export interface RouterTextResult {
  text: string;
  keyId: string;
  provider: ProviderKeyEntry["provider"];
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  groundingUrls: string[];
  failoverEvents: FailoverEvent[];
}

export interface ProbeResult {
  ok: boolean;
  keyId?: string;
  provider: ProviderKeyEntry["provider"];
  model: string;
  latencyMs: number;
  jsonSchemaSupported: boolean;
  httpStatus?: number;
  error?: string;
}

export interface EmbedResult {
  embeddings: number[][];
  keyId: string;
  provider: ProviderKeyEntry["provider"];
  model: string;
  latencyMs: number;
  failoverEvents?: FailoverEvent[];
}

export class AdapterHttpError extends Error {
  readonly status: number;
  readonly retryAfterHeader?: string;
  readonly isTimeout: boolean;

  constructor(
    message: string,
    opts: { status: number; retryAfterHeader?: string; isTimeout?: boolean; cause?: unknown },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "AdapterHttpError";
    this.status = opts.status;
    this.retryAfterHeader = opts.retryAfterHeader;
    this.isTimeout = Boolean(opts.isTimeout);
  }
}

export class AllKeysExhaustedError extends Error {
  readonly earliestCooldownUntilMs: number | undefined;
  readonly failoverEvents: FailoverEvent[];

  constructor(
    earliestCooldownUntilMs: number | undefined,
    failoverEvents: FailoverEvent[] = [],
    message?: string,
  ) {
    const suffix =
      earliestCooldownUntilMs !== undefined
        ? ` Earliest cooldown ends at ${new Date(earliestCooldownUntilMs).toISOString()}.`
        : " No healthy or cooling-down keys remain.";
    super(message ?? `All eligible API keys are exhausted.${suffix}`);
    this.name = "AllKeysExhaustedError";
    this.earliestCooldownUntilMs = earliestCooldownUntilMs;
    this.failoverEvents = failoverEvents;
  }
}

export interface KeyPoolRouterConfig {
  keys: ProviderKeyEntry[];
  initialBuckets?: TokenBucketState[];
  proxyBaseUrl?: string;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  random?: () => number;
  onFailover?: (event: FailoverEvent) => void;
  onStateChange?: (keys: ProviderKeyEntry[], buckets: TokenBucketState[]) => void;
}
