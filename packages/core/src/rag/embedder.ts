import {
  embedWithGemini,
  embedWithOpenAICompat,
  getProviderCatalogEntry,
  type FetchLike,
} from "../providers/index.js";
import type { ProviderId, ProviderKeyEntry } from "../schemas/index.js";

export type RagEmbeddingMode = "local-transformers" | "byok-api" | "bm25-only";

export interface RagEmbedder {
  readonly mode: RagEmbeddingMode;
  readonly model?: string;
  readonly dimensions?: number;
  embed(texts: string[]): Promise<number[][] | null>;
}

export function createBm25OnlyEmbedder(): RagEmbedder {
  return {
    mode: "bm25-only",
    embed: async () => null,
  };
}

export interface CallbackEmbedderOptions {
  mode?: RagEmbeddingMode;
  model?: string;
  dimensions?: number;
  batchSize?: number;
  embed: (texts: string[]) => Promise<number[][] | null>;
}

export function createCallbackEmbedder(
  opts: CallbackEmbedderOptions,
): RagEmbedder {
  const mode = opts.mode ?? "local-transformers";
  const batchSize = Math.max(1, opts.batchSize ?? 64);

  return {
    mode,
    model: opts.model,
    dimensions: opts.dimensions,
    async embed(texts: string[]): Promise<number[][] | null> {
      if (texts.length === 0) return [];
      if (texts.length <= batchSize) {
        return opts.embed(texts);
      }

      const allVectors: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const res = await opts.embed(batch);
        if (res === null) {
          return null;
        }
        allVectors.push(...res);
      }
      return allVectors;
    },
  };
}

export interface ByokApiEmbedderOptions {
  provider?: ProviderId;
  key?: ProviderKeyEntry;
  apiKey?: string;
  model?: string;
  dimensions?: number;
  baseUrl?: string;
  proxyBaseUrl?: string;
  useProxy?: boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  batchSize?: number;
  signal?: AbortSignal;
}

export function createByokApiEmbedder(opts: ByokApiEmbedderOptions): RagEmbedder {
  const provider: ProviderId =
    opts.provider ?? opts.key?.provider ?? "google-ai-studio";
  const apiKey = opts.apiKey ?? opts.key?.apiKey ?? "";
  const catalogEntry = getProviderCatalogEntry(provider);
  const adapter =
    catalogEntry?.adapter ??
    (provider === "google-ai-studio" ? "gemini" : "openai-compat");

  const defaultModel =
    adapter === "gemini" ? "gemini-embedding-001" : "text-embedding-3-small";
  const model = opts.model ?? opts.key?.model ?? defaultModel;
  const baseUrl =
    opts.baseUrl ?? opts.key?.baseUrl ?? catalogEntry?.defaultBaseUrl ?? "";
  const useProxy =
    opts.useProxy ?? opts.key?.useProxy ?? catalogEntry?.requiresProxyByDefault;
  const batchSize = Math.max(1, opts.batchSize ?? 32);

  return {
    mode: "byok-api",
    model,
    dimensions: opts.dimensions,
    async embed(texts: string[]): Promise<number[][] | null> {
      if (texts.length === 0) return [];

      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        if (adapter === "gemini") {
          const vectors = await embedWithGemini(
            {
              apiKey,
              baseUrl: baseUrl || undefined,
              proxyBaseUrl: opts.proxyBaseUrl,
              useProxy,
              fetchImpl: opts.fetchImpl,
              timeoutMs: opts.timeoutMs,
            },
            model,
            batch,
            opts.signal,
          );
          out.push(...vectors);
        } else {
          if (!baseUrl) {
            throw new Error(
              `Base URL is required for OpenAI-compatible embeddings on provider "${provider}"`,
            );
          }
          const vectors = await embedWithOpenAICompat(
            {
              provider,
              apiKey,
              baseUrl,
              proxyBaseUrl: opts.proxyBaseUrl,
              useProxy,
              fetchImpl: opts.fetchImpl,
              timeoutMs: opts.timeoutMs,
            },
            model,
            batch,
            opts.signal,
          );
          out.push(...vectors);
        }
      }
      return out;
    },
  };
}
