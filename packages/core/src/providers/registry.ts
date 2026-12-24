import {
  ProviderCatalogEntrySchema,
  type ProviderCatalogEntry,
  type ProviderId,
} from "../schemas/index.js";

const RAW_PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  {
    provider: "google-ai-studio",
    displayName: "Google AI Studio (Gemini)",
    adapter: "gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "MAY_TRAIN",
    privacyNotice:
      "Free tier outside EEA/UK/Switzerland may use submitted prompts to improve Google products. Use paid tier or local Ollama/LM Studio for confidential corporate documents.",
    defaultModels: [
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon (Frontier Reasoning)",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 65536,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 500 },
        inputUsdPer1M: 2.0,
        outputUsdPer1M: 12.0,
      },
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon (Fast Frontier)",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 65536,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 1000 },
        inputUsdPer1M: 0.5,
        outputUsdPer1M: 3.0,
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen (Fast General)",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 65536,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 1500 },
        inputUsdPer1M: 0.25,
        outputUsdPer1M: 1.5,
      },
      {
        id: "gemini-helium",
        label: "Gemini Helium (Token-Efficient Default)",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 65536,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 1500 },
        inputUsdPer1M: 0.15,
        outputUsdPer1M: 0.6,
      },
      {
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 65536,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 1500 },
        inputUsdPer1M: 0.15,
        outputUsdPer1M: 0.6,
      },
      {
        id: "gemini-3.6-flash",
        label: "Gemini 3.6 Flash",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 32768,
        defaultLimits: { rpm: 15, tpm: 1000000, rpd: 1500 },
        inputUsdPer1M: 0.1,
        outputUsdPer1M: 0.4,
      },
      {
        id: "gemini-3.5-flash-lite",
        label: "Gemini 3.5 Flash-Lite (Ultra Fast)",
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1048576,
        maxOutputTokens: 32768,
        defaultLimits: { rpm: 30, tpm: 1000000, rpd: 1500 },
        inputUsdPer1M: 0.05,
        outputUsdPer1M: 0.2,
      },
      {
        id: "gemini-embedding-001",
        label: "Gemini Embedding 001 (Text Embeddings)",
        jsonSchema: false,
        thinking: false,
        vision: false,
        maxContextTokens: 8192,
        maxOutputTokens: 3072,
        defaultLimits: { rpm: 100, tpm: 1000000, rpd: 5000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "openrouter",
    displayName: "OpenRouter",
    adapter: "openai-compat",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    supportsBrowserCors: true,
    requiresProxyByDefault: false,
    defaultPrivacyTier: "ZERO_RETENTION",
    privacyNotice:
      "Data retention depends on the upstream model provider selected in OpenRouter. Enable Zero Data Retention (ZDR) filtering in your OpenRouter account for confidential reviews.",
    defaultModels: [
      {
        id: "openrouter/free",
        label: "OpenRouter Free Auto-Router",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 131072,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 200000, rpd: 50 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "deepseek/deepseek-r1:free",
        label: "DeepSeek R1 (:free)",
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 200000, rpd: 50 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct:free",
        label: "Llama 3.3 70B Instruct (:free)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 200000, rpd: 50 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "qwen/qwen-2.5-72b-instruct:free",
        label: "Qwen 2.5 72B Instruct (:free)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 200000, rpd: 50 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "groq",
    displayName: "Groq Cloud",
    adapter: "openai-compat",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "ZERO_RETENTION",
    privacyNotice:
      "Groq Cloud requires the stateless CORS proxy in browser environments. Verify your Groq Data Controls setting before submitting sensitive files.",
    defaultModels: [
      {
        id: "llama-3.3-70b-versatile",
        label: "Llama 3.3 70B Versatile",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 12000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "llama-3.1-8b-instant",
        label: "Llama 3.1 8B Instant (Fast Repair/Extract)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 20000, rpd: 14400 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "qwen-qwq-32b",
        label: "Qwen QwQ 32B (Reasoning)",
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 16384,
        defaultLimits: { rpm: 30, tpm: 12000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "cerebras",
    displayName: "Cerebras Inference",
    adapter: "openai-compat",
    defaultBaseUrl: "https://api.cerebras.ai/v1",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "ZERO_RETENTION",
    privacyNotice:
      "Cerebras Inference requires the stateless CORS proxy in browser environments.",
    defaultModels: [
      {
        id: "llama-3.3-70b",
        label: "Llama 3.3 70B",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 32768,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 60000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "qwen-3-32b",
        label: "Qwen 3 32B",
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 32768,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 60000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "mistral",
    displayName: "Mistral AI (La Plateforme)",
    adapter: "openai-compat",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "MAY_TRAIN",
    privacyNotice:
      "Mistral Free / Experiment tier may use submitted prompts for model training unless opted out in Mistral's Admin Console or upgraded to a paid zero-retention plan.",
    defaultModels: [
      {
        id: "mistral-large-latest",
        label: "Mistral Large Latest",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 500000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "mistral-small-latest",
        label: "Mistral Small Latest (Fast)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 500000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "codestral-latest",
        label: "Codestral Latest",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 30, tpm: 500000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "nvidia-nim",
    displayName: "NVIDIA NIM",
    adapter: "openai-compat",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "ZERO_RETENTION",
    privacyNotice:
      "NVIDIA NIM developer tier is for prototyping and requires the stateless CORS proxy in browser environments.",
    defaultModels: [
      {
        id: "meta/llama-3.3-70b-instruct",
        label: "Llama 3.3 70B Instruct (NIM)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 40, tpm: 200000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "deepseek-ai/deepseek-r1",
        label: "DeepSeek R1 (NIM)",
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 40, tpm: 200000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "qwen/qwen2.5-72b-instruct",
        label: "Qwen 2.5 72B Instruct (NIM)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 40, tpm: 200000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "sambanova",
    displayName: "SambaNova Cloud",
    adapter: "openai-compat",
    defaultBaseUrl: "https://api.sambanova.ai/v1",
    supportsBrowserCors: false,
    requiresProxyByDefault: true,
    defaultPrivacyTier: "ZERO_RETENTION",
    privacyNotice:
      "SambaNova Cloud starter/dev tier requires the stateless CORS proxy in browser environments.",
    defaultModels: [
      {
        id: "Meta-Llama-3.3-70B-Instruct",
        label: "Llama 3.3 70B Instruct",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 150000, rpd: 500 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "DeepSeek-R1-Distill-Llama-70B",
        label: "DeepSeek R1 Distill Llama 70B",
        jsonSchema: true,
        thinking: true,
        vision: false,
        maxContextTokens: 128000,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 20, tpm: 150000, rpd: 500 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "Meta-Llama-3.1-8B-Instruct",
        label: "Llama 3.1 8B Instruct (Fast)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 16384,
        maxOutputTokens: 4096,
        defaultLimits: { rpm: 30, tpm: 200000, rpd: 1000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "ollama",
    displayName: "Ollama (Local Private)",
    adapter: "openai-compat",
    defaultBaseUrl: "http://localhost:11434/v1",
    supportsBrowserCors: true,
    requiresProxyByDefault: false,
    defaultPrivacyTier: "LOCAL_PRIVATE",
    privacyNotice:
      "100% local private execution on your machine. Set OLLAMA_ORIGINS=* when calling from a browser origin.",
    defaultModels: [
      {
        id: "llama3.3:70b",
        label: "Llama 3.3 70B (Local)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 131072,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 1000, tpm: 10000000, rpd: 100000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "qwen2.5:14b",
        label: "Qwen 2.5 14B (Local Fast)",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 32768,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 1000, tpm: 10000000, rpd: 100000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
      {
        id: "nomic-embed-text",
        label: "Nomic Embed Text (Local Embeddings)",
        jsonSchema: false,
        thinking: false,
        vision: false,
        maxContextTokens: 8192,
        maxOutputTokens: 768,
        defaultLimits: { rpm: 2000, tpm: 10000000, rpd: 100000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "lm-studio",
    displayName: "LM Studio (Local Private)",
    adapter: "openai-compat",
    defaultBaseUrl: "http://localhost:1234/v1",
    supportsBrowserCors: true,
    requiresProxyByDefault: false,
    defaultPrivacyTier: "LOCAL_PRIVATE",
    privacyNotice:
      "100% local private execution on your machine via LM Studio Local Server (enable CORS in LM Studio server settings).",
    defaultModels: [
      {
        id: "local-model",
        label: "Active Loaded Model",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 32768,
        maxOutputTokens: 8192,
        defaultLimits: { rpm: 1000, tpm: 10000000, rpd: 100000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
  {
    provider: "custom",
    displayName: "Custom OpenAI-Compatible Endpoint",
    adapter: "openai-compat",
    defaultBaseUrl: "https://api.example.com/v1",
    supportsBrowserCors: true,
    requiresProxyByDefault: false,
    defaultPrivacyTier: "USER_CUSTOM",
    privacyNotice:
      "Custom OpenAI-compatible server (vLLM, LiteLLM, Azure AI Foundry, self-hosted). Privacy guarantees depend on your configured endpoint.",
    defaultModels: [
      {
        id: "custom-model",
        label: "Custom Model ID",
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 32768,
        maxOutputTokens: 4096,
        defaultLimits: { rpm: 60, tpm: 500000, rpd: 10000 },
        inputUsdPer1M: 0,
        outputUsdPer1M: 0,
      },
    ],
  },
];

export const PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze(
  RAW_PROVIDER_CATALOG.map((entry) => ProviderCatalogEntrySchema.parse(entry)),
);

const PROVIDER_CATALOG_MAP = new Map<ProviderId, ProviderCatalogEntry>(
  PROVIDER_CATALOG.map((entry) => [entry.provider, entry]),
);

export function getProviderCatalogEntry(
  providerId: ProviderId,
  catalog: readonly ProviderCatalogEntry[] = PROVIDER_CATALOG,
): ProviderCatalogEntry | undefined {
  if (catalog === PROVIDER_CATALOG) {
    return PROVIDER_CATALOG_MAP.get(providerId);
  }
  return catalog.find((entry) => entry.provider === providerId);
}

/**
 * Merges a user-supplied JSON catalog override (array of full or partial entries)
 * on top of the built-in catalog, validating every resulting entry against
 * ProviderCatalogEntrySchema.
 */
export function mergeProviderCatalog(
  overrideJson: string | unknown,
  baseCatalog: readonly ProviderCatalogEntry[] = PROVIDER_CATALOG,
): ProviderCatalogEntry[] {
  const parsed =
    typeof overrideJson === "string"
      ? (JSON.parse(overrideJson) as unknown)
      : overrideJson;
  if (!Array.isArray(parsed)) {
    throw new Error("Provider catalog override must be a JSON array.");
  }

  const mergedMap = new Map<ProviderId, ProviderCatalogEntry>(
    baseCatalog.map((entry) => [entry.provider, entry]),
  );

  for (const item of parsed) {
    if (typeof item !== "object" || item === null || !("provider" in item)) {
      throw new Error("Catalog override item must be an object with 'provider'.");
    }
    const candidate = item as Partial<ProviderCatalogEntry> & {
      provider: ProviderId;
    };
    const existing = mergedMap.get(candidate.provider);
    if (!existing) {
      const validated = ProviderCatalogEntrySchema.parse(candidate);
      mergedMap.set(validated.provider, validated);
      continue;
    }

    let mergedModels = existing.defaultModels;
    if (Array.isArray(candidate.defaultModels)) {
      const modelMap = new Map(existing.defaultModels.map((m) => [m.id, m]));
      for (const m of candidate.defaultModels) {
        modelMap.set(m.id, m);
      }
      mergedModels = Array.from(modelMap.values());
    }

    const validated = ProviderCatalogEntrySchema.parse({
      ...existing,
      ...candidate,
      defaultModels: mergedModels,
    });
    mergedMap.set(validated.provider, validated);
  }

  return Array.from(mergedMap.values());
}
