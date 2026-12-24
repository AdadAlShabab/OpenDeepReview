import {
  BudgetEstimateSchema,
  type BudgetEstimate,
  type ContextMode,
  type ProviderCatalogEntry,
  type ProviderKeyEntry,
  type TokenBucketState,
  type Topology,
} from "../schemas/index.js";
import { getProviderCatalogEntry, PROVIDER_CATALOG } from "./registry.js";
import { utcDayKey } from "./router.js";

export interface EstimateReviewBudgetInput {
  docTokens: number;
  topology: Topology;
  contextMode: ContextMode;
  keys: readonly ProviderKeyEntry[];
  bucketStates?: readonly TokenBucketState[];
  isMultiFileBundle?: boolean;
  catalog?: readonly ProviderCatalogEntry[];
  nowMs?: number;
}

const TOPOLOGY_PROFILES: Record<
  Topology,
  {
    baseCalls: number;
    callsPer30kTokens: number;
    inputFactor: Record<"GLOBAL" | "RAG" | "RLM", number>;
    avgOutputTokensPerCall: number;
    avgLatencyPerCallSec: number;
  }
> = {
  LOW: {
    baseCalls: 3,
    callsPer30kTokens: 1,
    inputFactor: { GLOBAL: 1.3, RAG: 0.75, RLM: 0.5 },
    avgOutputTokensPerCall: 900,
    avgLatencyPerCallSec: 3,
  },
  MID: {
    baseCalls: 10,
    callsPer30kTokens: 2,
    inputFactor: { GLOBAL: 2.5, RAG: 1.4, RLM: 0.9 },
    avgOutputTokensPerCall: 1200,
    avgLatencyPerCallSec: 4,
  },
  HIGH: {
    baseCalls: 20,
    callsPer30kTokens: 3,
    inputFactor: { GLOBAL: 4.0, RAG: 2.2, RLM: 1.35 },
    avgOutputTokensPerCall: 1400,
    avgLatencyPerCallSec: 5,
  },
  EXTRA_HIGH: {
    baseCalls: 34,
    callsPer30kTokens: 5,
    inputFactor: { GLOBAL: 5.5, RAG: 3.1, RLM: 1.9 },
    avgOutputTokensPerCall: 1600,
    avgLatencyPerCallSec: 5,
  },
};

export function resolveContextMode(
  requestedMode: ContextMode,
  docTokens: number,
  activeKeys: readonly ProviderKeyEntry[],
  isMultiFileBundle = false,
): "GLOBAL" | "RAG" | "RLM" {
  if (requestedMode !== "AUTO") {
    return requestedMode;
  }

  const maxCtx = activeKeys.reduce(
    (max, k) => Math.max(max, k.capabilities.maxContextTokens),
    0,
  );

  if (
    isMultiFileBundle ||
    docTokens > 150_000 ||
    (maxCtx > 0 && maxCtx <= 32_768)
  ) {
    return "RLM";
  }

  if (docTokens <= 25_000 && (maxCtx === 0 || docTokens <= maxCtx * 0.6)) {
    return "GLOBAL";
  }

  return "RAG";
}

function roundUsd(amount: number): number {
  return Math.round(Math.max(0, amount) * 10_000) / 10_000;
}

export function estimateReviewBudget(
  input: EstimateReviewBudgetInput,
): BudgetEstimate {
  const nowMs = input.nowMs ?? Date.now();
  const todayUtc = utcDayKey(nowMs);
  const catalog = input.catalog ?? PROVIDER_CATALOG;
  const docTokens = Math.max(1, Math.round(input.docTokens));

  const activeKeys = input.keys.filter(
    (k) => k.enabled && k.circuitState !== "DISABLED_AUTH",
  );

  const resolvedMode = resolveContextMode(
    input.contextMode,
    docTokens,
    activeKeys,
    input.isMultiFileBundle,
  );

  const profile = TOPOLOGY_PROFILES[input.topology];
  const extraCalls =
    resolvedMode === "GLOBAL"
      ? 0
      : Math.floor(docTokens / 30_000) * profile.callsPer30kTokens;

  const estimatedCalls = Math.max(1, profile.baseCalls + extraCalls);
  const estimatedInputTokens = Math.max(
    docTokens,
    Math.round(docTokens * profile.inputFactor[resolvedMode] + estimatedCalls * 800),
  );
  const estimatedOutputTokens = estimatedCalls * profile.avgOutputTokensPerCall;

  // Compute cost estimates across active keys
  const bucketMap = new Map(
    (input.bucketStates ?? []).map((b) => [b.keyId, b]),
  );

  let remainingRpd = 0;
  let totalRpm = 0;
  const keyCostsUsd: number[] = [];

  for (const key of activeKeys) {
    const bucket = bucketMap.get(key.id);
    const usedToday =
      bucket && bucket.dayKeyUtc === todayUtc ? bucket.requestsToday : 0;
    remainingRpd += Math.max(0, key.limits.rpd - usedToday);
    totalRpm += key.limits.rpm;

    const entry = getProviderCatalogEntry(key.provider, catalog);
    const modelMeta = entry?.defaultModels.find((m) => m.id === key.model);
    if (!modelMeta || key.privacyTier === "LOCAL_PRIVATE") {
      keyCostsUsd.push(0);
    } else {
      const cost =
        (estimatedInputTokens / 1_000_000) * modelMeta.inputUsdPer1M +
        (estimatedOutputTokens / 1_000_000) * modelMeta.outputUsdPer1M;
      keyCostsUsd.push(cost);
    }
  }

  let lowCostUsd = 0;
  let medianCostUsd = 0;
  let highCostUsd = 0;

  if (keyCostsUsd.length > 0) {
    const sorted = [...keyCostsUsd].sort((a, b) => a - b);
    const minCost = sorted[0] ?? 0;
    const maxCost = sorted[sorted.length - 1] ?? 0;
    const midCost = sorted[Math.floor(sorted.length / 2)] ?? 0;
    lowCostUsd = roundUsd(minCost * 0.85);
    medianCostUsd = roundUsd(midCost);
    highCostUsd = roundUsd(maxCost * 1.25);
  }

  const effectiveRpm = Math.max(1, totalRpm);
  const queueWaitSec =
    estimatedCalls > effectiveRpm
      ? Math.ceil(((estimatedCalls - effectiveRpm) / effectiveRpm) * 60)
      : 0;
  const estimatedWallClockSec = Math.max(
    5,
    Math.round(
      (estimatedCalls * profile.avgLatencyPerCallSec) /
        Math.min(Math.max(1, activeKeys.length), 3) +
        queueWaitSec,
    ),
  );

  const fitsRemainingDailyQuota =
    activeKeys.length > 0 && remainingRpd >= estimatedCalls;
  const requiresPrivacyConsent = activeKeys.some(
    (k) => k.privacyTier === "MAY_TRAIN",
  );

  const warnings: string[] = [];
  if (activeKeys.length === 0) {
    warnings.push("No enabled healthy API keys are configured.");
  }
  if (requiresPrivacyConsent) {
    warnings.push(
      "One or more active keys (e.g., Google AI Studio Free or Mistral Free) may allow the provider to train on submitted prompts.",
    );
  }
  if (activeKeys.length > 0 && !fitsRemainingDailyQuota) {
    warnings.push(
      `Estimated calls (${estimatedCalls}) exceed remaining daily pool quota (${remainingRpd}). Checkpointed execution will pause cleanly if exhausted.`,
    );
  }
  if (docTokens > 300_000) {
    warnings.push(
      "Document exceeds 300,000 tokens; Hybrid RAG + RLM recursive mode is recommended.",
    );
  }

  return BudgetEstimateSchema.parse({
    topology: input.topology,
    contextMode: resolvedMode,
    estimatedCalls,
    estimatedInputTokens,
    estimatedOutputTokens,
    lowCostUsd,
    medianCostUsd,
    highCostUsd,
    estimatedWallClockSec,
    fitsRemainingDailyQuota,
    warnings,
    requiresPrivacyConsent,
  });
}
