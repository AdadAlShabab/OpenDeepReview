import { z } from "zod";
import { TopologySchema } from "./review.js";

export const ProviderIdSchema = z.enum([
  "google-ai-studio",
  "openrouter",
  "groq",
  "cerebras",
  "mistral",
  "nvidia-nim",
  "sambanova",
  "ollama",
  "lm-studio",
  "custom",
]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const PrivacyTierSchema = z.enum([
  "LOCAL_PRIVATE",
  "ZERO_RETENTION",
  "MAY_TRAIN",
  "USER_CUSTOM",
]);
export type PrivacyTier = z.infer<typeof PrivacyTierSchema>;

export const RoleTagSchema = z.enum([
  "segmenter",
  "reviewer",
  "verifier",
  "synthesizer",
  "scout",
  "fast",
  "vision",
]);
export type RoleTag = z.infer<typeof RoleTagSchema>;

export const RateLimitsSchema = z.object({
  rpm: z.number().int().nonnegative(),
  tpm: z.number().int().nonnegative(),
  rpd: z.number().int().nonnegative(),
});
export type RateLimits = z.infer<typeof RateLimitsSchema>;

export const ProviderCatalogModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  jsonSchema: z.boolean(),
  thinking: z.boolean(),
  vision: z.boolean(),
  maxContextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  defaultLimits: RateLimitsSchema,
  inputUsdPer1M: z.number().nonnegative(),
  outputUsdPer1M: z.number().nonnegative(),
});
export type ProviderCatalogModel = z.infer<typeof ProviderCatalogModelSchema>;

export const ProviderCatalogEntrySchema = z.object({
  provider: ProviderIdSchema,
  displayName: z.string().min(1),
  adapter: z.enum(["gemini", "openai-compat"]),
  defaultBaseUrl: z.url(),
  supportsBrowserCors: z.boolean(),
  requiresProxyByDefault: z.boolean(),
  defaultPrivacyTier: PrivacyTierSchema,
  privacyNotice: z.string(),
  defaultModels: z.array(ProviderCatalogModelSchema),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

export const ProviderCapabilitiesSchema = z.object({
  jsonSchema: z.boolean(),
  thinking: z.boolean(),
  vision: z.boolean(),
  maxContextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const ProviderKeyEntrySchema = z.object({
  id: z.string().min(1),
  provider: ProviderIdSchema,
  label: z.string(),
  apiKey: z.string(),
  baseUrl: z.url().optional(),
  model: z.string().min(1),
  capabilities: ProviderCapabilitiesSchema,
  limits: RateLimitsSchema,
  priority: z.number().int(),
  privacyTier: PrivacyTierSchema,
  roleTags: z.array(RoleTagSchema),
  enabled: z.boolean(),
  useProxy: z.boolean().optional(),
  circuitState: z.enum(["HEALTHY", "COOLDOWN", "DISABLED_AUTH"]),
  cooldownUntil: z.number().optional(),
  lastProbeAt: z.string().optional(),
  lastProbeLatencyMs: z.number().nonnegative().optional(),
});
export type ProviderKeyEntry = z.infer<typeof ProviderKeyEntrySchema>;

export const TokenBucketStateSchema = z.object({
  keyId: z.string().min(1),
  minuteWindowStartMs: z.number().nonnegative(),
  requestsInMinute: z.number().int().nonnegative(),
  tokensInMinute: z.number().int().nonnegative(),
  dayKeyUtc: z.string(),
  requestsToday: z.number().int().nonnegative(),
  tokensToday: z.number().int().nonnegative(),
  cooldownUntilMs: z.number().nonnegative().optional(),
});
export type TokenBucketState = z.infer<typeof TokenBucketStateSchema>;

export const FailoverReasonSchema = z.enum([
  "RATE_LIMIT_429",
  "AUTH_ERROR_401",
  "SERVER_ERROR_5XX",
  "TIMEOUT",
  "MALFORMED_JSON",
]);
export type FailoverReason = z.infer<typeof FailoverReasonSchema>;

export const FailoverEventSchema = z.object({
  timestamp: z.string(),
  fromKeyId: z.string(),
  toKeyId: z.string().optional(),
  reason: FailoverReasonSchema,
  httpStatus: z.number().int().optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  role: RoleTagSchema,
});
export type FailoverEvent = z.infer<typeof FailoverEventSchema>;

export const BudgetEstimateSchema = z.object({
  topology: TopologySchema,
  contextMode: z.enum(["GLOBAL", "RAG", "RLM"]),
  estimatedCalls: z.number().int().nonnegative(),
  estimatedInputTokens: z.number().int().nonnegative(),
  estimatedOutputTokens: z.number().int().nonnegative(),
  lowCostUsd: z.number().nonnegative(),
  medianCostUsd: z.number().nonnegative(),
  highCostUsd: z.number().nonnegative(),
  estimatedWallClockSec: z.number().nonnegative(),
  fitsRemainingDailyQuota: z.boolean(),
  warnings: z.array(z.string()),
  requiresPrivacyConsent: z.boolean(),
});
export type BudgetEstimate = z.infer<typeof BudgetEstimateSchema>;
