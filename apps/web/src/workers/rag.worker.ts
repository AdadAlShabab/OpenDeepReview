/// <reference lib="webworker" />
import {
  createBm25OnlyEmbedder,
  createCallbackEmbedder,
  HybridRagStore,
  type RagEmbedder,
} from "@opendeepreview/core/rag";
import type { FailoverEvent } from "@opendeepreview/core/schemas";
import type {
  RagWorkerEmbeddingMode,
  RagWorkerIncoming,
  RagWorkerOutgoing,
} from "./protocol.js";

type FeatureExtractionOutput = {
  tolist(): number[][];
};

type FeatureExtractor = (
  texts: string[],
  options?: { pooling?: string; normalize?: boolean },
) => Promise<FeatureExtractionOutput>;

class RagAllKeysExhaustedError extends Error {
  readonly code = "ALL_KEYS_EXHAUSTED" as const;
  readonly earliestCooldownUntilMs: number | undefined;
  readonly failoverEvents: FailoverEvent[];

  constructor(
    message: string,
    earliestCooldownUntilMs?: number,
    failoverEvents: FailoverEvent[] = [],
  ) {
    super(message);
    this.name = "RagAllKeysExhaustedError";
    this.earliestCooldownUntilMs = earliestCooldownUntilMs;
    this.failoverEvents = failoverEvents;
  }
}

let activeStore: HybridRagStore | null = null;
let cachedExtractor: FeatureExtractor | null = null;
let activeAbortController: AbortController | null = null;
const pendingEmbedRpcs = new Map<
  string,
  { resolve: (vectors: number[][]) => void; reject: (err: Error) => void }
>();

function postMsg(msg: RagWorkerOutgoing): void {
  self.postMessage(msg);
}

function createByokRpcEmbedder(requestId: string): RagEmbedder {
  return createCallbackEmbedder({
    mode: "byok-api",
    model: "byok-rpc",
    batchSize: 32,
    embed: (texts: string[]) =>
      new Promise<number[][]>((resolve, reject) => {
        if (activeAbortController?.signal.aborted) {
          reject(new Error("RAG operation cancelled."));
          return;
        }
        const rpcId = `emb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        pendingEmbedRpcs.set(rpcId, { resolve, reject });
        postMsg({
          id: requestId,
          type: "rpc_embed_request",
          rpcId,
          texts,
        });
      }),
  });
}

async function getLocalTransformerExtractor(
  requestId: string,
): Promise<FeatureExtractor> {
  if (cachedExtractor) return cachedExtractor;

  const transformers = await import("@huggingface/transformers");
  const modelId = "Xenova/all-MiniLM-L6-v2";
  const hasWebGpu =
    typeof navigator !== "undefined" &&
    "gpu" in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu);

  const progressCallback = (info: Record<string, unknown>) => {
    if (activeAbortController?.signal.aborted) return;
    const rawProgress =
      typeof info.progress === "number" ? info.progress : 0;
    const status = typeof info.status === "string" ? info.status : "loading";
    postMsg({
      id: requestId,
      type: "progress",
      stage: "model_download",
      progress: Math.min(100, Math.max(0, Math.round(rawProgress))),
      message: `Local embedder (${modelId}): ${status}`,
    });
  };

  try {
    const extractor = await transformers.pipeline(
      "feature-extraction",
      modelId,
      {
        device: hasWebGpu ? "webgpu" : "wasm",
        progress_callback: progressCallback,
      } as Record<string, unknown>,
    );
    cachedExtractor = extractor as unknown as FeatureExtractor;
    return cachedExtractor;
  } catch {
    const fallbackExtractor = await transformers.pipeline(
      "feature-extraction",
      modelId,
      {
        device: "wasm",
        progress_callback: progressCallback,
      } as Record<string, unknown>,
    );
    cachedExtractor = fallbackExtractor as unknown as FeatureExtractor;
    return cachedExtractor;
  }
}

function createLocalTransformersEmbedder(requestId: string): RagEmbedder {
  return createCallbackEmbedder({
    mode: "local-transformers",
    model: "Xenova/all-MiniLM-L6-v2",
    dimensions: 384,
    batchSize: 16,
    embed: async (texts: string[]) => {
      if (activeAbortController?.signal.aborted) {
        throw new Error("RAG embedding cancelled.");
      }
      const extractor = await getLocalTransformerExtractor(requestId);
      if (activeAbortController?.signal.aborted) {
        throw new Error("RAG embedding cancelled.");
      }
      const output = await extractor(texts, {
        pooling: "mean",
        normalize: true,
      });
      return output.tolist();
    },
  });
}

function resolveEmbedder(
  mode: RagWorkerEmbeddingMode,
  requestId: string,
): RagEmbedder {
  if (mode === "local-transformers") {
    return createLocalTransformersEmbedder(requestId);
  }
  if (mode === "byok-api") {
    return createByokRpcEmbedder(requestId);
  }
  return createBm25OnlyEmbedder();
}

self.addEventListener("message", async (event: MessageEvent<RagWorkerIncoming>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "cancel") {
    activeAbortController?.abort();
    for (const [rpcId, pending] of pendingEmbedRpcs.entries()) {
      pending.reject(new Error("RAG operation cancelled."));
      pendingEmbedRpcs.delete(rpcId);
    }
    return;
  }

  if (msg.type === "rpc_embed_result") {
    const pending = pendingEmbedRpcs.get(msg.rpcId);
    if (!pending) return;
    pendingEmbedRpcs.delete(msg.rpcId);
    if (msg.error || !msg.vectors) {
      if (msg.errorCode === "ALL_KEYS_EXHAUSTED") {
        pending.reject(
          new RagAllKeysExhaustedError(
            msg.error ?? "All eligible API keys are exhausted.",
            msg.earliestCooldownUntilMs,
            msg.failoverEvents,
          ),
        );
      } else {
        pending.reject(new Error(msg.error ?? "Missing RPC embedding vectors."));
      }
    } else {
      pending.resolve(msg.vectors);
    }
    return;
  }

  try {
    if (msg.type === "build") {
      activeAbortController = new AbortController();
      postMsg({
        id: msg.id,
        type: "progress",
        stage: "indexing",
        progress: 10,
        message: `Building ${msg.embeddingMode} RAG index...`,
      });
      const embedder = resolveEmbedder(msg.embeddingMode, msg.id);
      activeStore = await HybridRagStore.build({
        doc: msg.doc,
        embedder,
      });
      if (activeAbortController.signal.aborted) {
        throw new Error("RAG build cancelled.");
      }
      const snapshot = activeStore.serializeSnapshot();
      postMsg({
        id: msg.id,
        type: "build_result",
        snapshot,
      });
      return;
    }

    if (msg.type === "restore") {
      const embedder = msg.embeddingMode
        ? resolveEmbedder(msg.embeddingMode, msg.id)
        : createBm25OnlyEmbedder();
      activeStore = await HybridRagStore.restoreSnapshot(msg.snapshot, {
        embedder,
        sourceSpanMap: msg.sourceSpanMap,
      });
      postMsg({
        id: msg.id,
        type: "restore_result",
        ok: true,
      });
      return;
    }

    if (msg.type === "retrieve") {
      if (!activeStore) {
        throw new Error("RAG store is not initialized yet.");
      }
      const storeMode = activeStore.getEmbeddingInfo().mode;
      const perRequestEmbedder =
        storeMode !== "bm25-only"
          ? resolveEmbedder(storeMode, msg.id)
          : undefined;
      const cards = await activeStore.retrieveEvidence(msg.query, {
        topK: msg.topK,
        blockTypes: msg.blockTypes,
        expandCrossRef: msg.expandCrossRef,
        promoteToParent: msg.promoteToParent,
        maxEvidenceTokens: msg.maxEvidenceTokens,
        mode: msg.mode,
        ...(perRequestEmbedder ? { embedder: perRequestEmbedder } : {}),
      });
      postMsg({
        id: msg.id,
        type: "retrieve_result",
        cards,
      });
    }
  } catch (err) {
    if (err instanceof RagAllKeysExhaustedError) {
      postMsg({
        id: msg.id,
        type: "error",
        error: err.message,
        errorCode: "ALL_KEYS_EXHAUSTED",
        earliestCooldownUntilMs: err.earliestCooldownUntilMs,
        failoverEvents: err.failoverEvents,
      });
    } else {
      postMsg({
        id: msg.id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
});
