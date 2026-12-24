import {
  ingestDocument,
  ingestDocumentBundle,
  type IngestInput,
} from "@opendeepreview/core/ingest";
import {
  AllKeysExhaustedError,
  type KeyPoolRouter,
} from "@opendeepreview/core/providers";
import {
  createBm25OnlyEmbedder,
  createCallbackEmbedder,
  HybridRagStore,
  type RagEmbedder,
} from "@opendeepreview/core/rag";
import {
  createPyodideBridge,
  createRouterRlmPlanner,
  createRouterSubCallExecutor,
  runRlmLoop,
  type RlmSubCallExecutor,
} from "@opendeepreview/core/rlm";
import type {
  BlockType,
  DomainRubricPack,
  FailoverEvent,
  NormalizedDocument,
  PipelineNodeTrace,
  RagEvidenceCard,
  RagSnapshot,
  RlmSessionState,
  Topology,
} from "@opendeepreview/core/schemas";
import type {
  IngestWorkerFilePayload,
  IngestWorkerRequest,
  IngestWorkerResponse,
  RagWorkerEmbeddingMode,
  RagWorkerIncoming,
  RagWorkerOutgoing,
  RlmWorkerIncoming,
  RlmWorkerOutgoing,
} from "../workers/protocol.js";

function createMessageId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function canUseWebWorkers(): boolean {
  return typeof Worker !== "undefined";
}

function serializeWorkerRpcError(err: unknown): {
  error: string;
  errorCode?: "ALL_KEYS_EXHAUSTED";
  earliestCooldownUntilMs?: number;
  failoverEvents?: FailoverEvent[];
} {
  if (err instanceof AllKeysExhaustedError) {
    return {
      error: err.message,
      errorCode: "ALL_KEYS_EXHAUSTED",
      earliestCooldownUntilMs: err.earliestCooldownUntilMs,
      failoverEvents: err.failoverEvents,
    };
  }
  return {
    error: err instanceof Error ? err.message : String(err),
  };
}

function deserializeWorkerRpcError(msg: {
  error: string;
  errorCode?: "ALL_KEYS_EXHAUSTED";
  earliestCooldownUntilMs?: number;
  failoverEvents?: FailoverEvent[];
}): Error {
  if (msg.errorCode === "ALL_KEYS_EXHAUSTED") {
    return new AllKeysExhaustedError(
      msg.earliestCooldownUntilMs,
      msg.failoverEvents ?? [],
      msg.error,
    );
  }
  return new Error(msg.error);
}

export async function ingestFilesViaWorker(
  files: Array<{
    data: Uint8Array | ArrayBuffer | string;
    fileName: string;
    mimeType?: string;
    title?: string;
  }>,
  options?: {
    bundleTitle?: string;
    bundleFileName?: string;
    docId?: string;
    onProgress?: (message: string) => void;
  },
): Promise<NormalizedDocument> {
  if (!canUseWebWorkers()) {
    const inputs: IngestInput[] = files.map((f) => ({
      data: f.data,
      fileName: f.fileName,
      mimeType: f.mimeType,
      title: f.title,
    }));
    if (inputs.length === 1) {
      return ingestDocument(inputs[0], { docId: options?.docId });
    }
    return ingestDocumentBundle(inputs, {
      bundleTitle: options?.bundleTitle,
      bundleFileName: options?.bundleFileName,
      docId: options?.docId,
    });
  }

  const worker = new Worker(
    new URL("../workers/ingest.worker.ts", import.meta.url),
    { type: "module" },
  );
  const reqId = createMessageId("ingest");

  try {
    const payloads: IngestWorkerFilePayload[] = [];
    const transferables: Transferable[] = [];

    for (const f of files) {
      if (typeof f.data === "string") {
        payloads.push({
          data: f.data,
          fileName: f.fileName,
          mimeType: f.mimeType,
          title: f.title,
        });
      } else {
        const view =
          f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
        const copy = new ArrayBuffer(view.byteLength);
        new Uint8Array(copy).set(view);
        transferables.push(copy);
        payloads.push({
          data: copy,
          fileName: f.fileName,
          mimeType: f.mimeType,
          title: f.title,
        });
      }
    }

    return await new Promise<NormalizedDocument>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<IngestWorkerResponse>) => {
        const msg = event.data;
        if (!msg || msg.id !== reqId) return;
        if (msg.type === "progress") {
          options?.onProgress?.(msg.message);
        } else if (msg.type === "result") {
          resolve(msg.doc);
        } else if (msg.type === "error") {
          reject(new Error(msg.error));
        }
      };
      worker.onerror = (err) => {
        reject(new Error(err.message || "Ingest worker failed."));
      };

      const req: IngestWorkerRequest = {
        id: reqId,
        type: "ingest",
        files: payloads,
        bundleTitle: options?.bundleTitle,
        bundleFileName: options?.bundleFileName,
        docId: options?.docId,
      };
      worker.postMessage(req, transferables);
    });
  } finally {
    worker.terminate();
  }
}

export class RagWorkerClient {
  private worker: Worker | null = null;
  private fallbackStore: HybridRagStore | null = null;

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(
        new URL("../workers/rag.worker.ts", import.meta.url),
        { type: "module" },
      );
    }
    return this.worker;
  }

  private resolveFallbackEmbedder(
    mode: RagWorkerEmbeddingMode,
    router?: KeyPoolRouter,
  ): RagEmbedder {
    if (mode === "byok-api" && router) {
      return createCallbackEmbedder({
        mode: "byok-api",
        model: "byok-router",
        batchSize: 32,
        embed: async (texts) => {
          const res = await router.embed(texts);
          return res.embeddings;
        },
      });
    }
    return createBm25OnlyEmbedder();
  }

  async buildIndex(params: {
    doc: NormalizedDocument;
    embeddingMode: RagWorkerEmbeddingMode;
    router?: KeyPoolRouter;
    onProgress?: (info: { stage: string; progress: number; message: string }) => void;
  }): Promise<RagSnapshot> {
    if (!canUseWebWorkers()) {
      const embedder = this.resolveFallbackEmbedder(
        params.embeddingMode,
        params.router,
      );
      this.fallbackStore = await HybridRagStore.build({
        doc: params.doc,
        embedder,
      });
      return this.fallbackStore.serializeSnapshot();
    }

    const worker = this.ensureWorker();
    const id = createMessageId("rag_build");

    return new Promise<RagSnapshot>((resolve, reject) => {
      const onMessage = async (event: MessageEvent<RagWorkerOutgoing>) => {
        const msg = event.data;
        if (!msg || msg.id !== id) return;
        if (msg.type === "progress") {
          params.onProgress?.({
            stage: msg.stage,
            progress: msg.progress,
            message: msg.message,
          });
        } else if (msg.type === "rpc_embed_request") {
          try {
            if (!params.router) {
              throw new Error("No KeyPoolRouter available for BYOK embeddings.");
            }
            const res = await params.router.embed(msg.texts);
            const reply: RagWorkerIncoming = {
              id,
              type: "rpc_embed_result",
              rpcId: msg.rpcId,
              vectors: res.embeddings,
            };
            worker.postMessage(reply);
          } catch (err) {
            const reply: RagWorkerIncoming = {
              id,
              type: "rpc_embed_result",
              rpcId: msg.rpcId,
              ...serializeWorkerRpcError(err),
            };
            worker.postMessage(reply);
          }
        } else if (msg.type === "build_result") {
          worker.removeEventListener("message", onMessage);
          resolve(msg.snapshot);
        } else if (msg.type === "error") {
          worker.removeEventListener("message", onMessage);
          reject(deserializeWorkerRpcError(msg));
        }
      };

      worker.addEventListener("message", onMessage);
      worker.postMessage({
        id,
        type: "build",
        doc: params.doc,
        embeddingMode: params.embeddingMode,
      } satisfies RagWorkerIncoming);
    });
  }

  async restoreSnapshot(params: {
    snapshot: RagSnapshot;
    sourceSpanMap: NormalizedDocument["sourceSpanMap"];
    embeddingMode?: RagWorkerEmbeddingMode;
    router?: KeyPoolRouter;
  }): Promise<void> {
    if (!canUseWebWorkers()) {
      const embedder = params.embeddingMode
        ? this.resolveFallbackEmbedder(params.embeddingMode, params.router)
        : createBm25OnlyEmbedder();
      this.fallbackStore = await HybridRagStore.restoreSnapshot(params.snapshot, {
        embedder,
        sourceSpanMap: params.sourceSpanMap,
      });
      return;
    }

    const worker = this.ensureWorker();
    const id = createMessageId("rag_restore");

    return new Promise<void>((resolve, reject) => {
      const onMessage = (event: MessageEvent<RagWorkerOutgoing>) => {
        const msg = event.data;
        if (!msg || msg.id !== id) return;
        if (msg.type === "restore_result") {
          worker.removeEventListener("message", onMessage);
          resolve();
        } else if (msg.type === "error") {
          worker.removeEventListener("message", onMessage);
          reject(new Error(msg.error));
        }
      };
      worker.addEventListener("message", onMessage);
      worker.postMessage({
        id,
        type: "restore",
        snapshot: params.snapshot,
        sourceSpanMap: params.sourceSpanMap,
        embeddingMode: params.embeddingMode,
      } satisfies RagWorkerIncoming);
    });
  }

  async retrieve(params: {
    query: string | string[];
    topK?: number;
    blockTypes?: BlockType[];
    expandCrossRef?: boolean;
    promoteToParent?: boolean;
    maxEvidenceTokens?: number;
    mode?: "hybrid" | "bm25";
    router?: KeyPoolRouter;
  }): Promise<RagEvidenceCard[]> {
    if (!canUseWebWorkers()) {
      if (!this.fallbackStore) {
        throw new Error("RAG store is not initialized yet.");
      }
      return this.fallbackStore.retrieveEvidence(params.query, {
        topK: params.topK,
        blockTypes: params.blockTypes,
        expandCrossRef: params.expandCrossRef,
        promoteToParent: params.promoteToParent,
        maxEvidenceTokens: params.maxEvidenceTokens,
        mode: params.mode,
      });
    }

    const worker = this.ensureWorker();
    const id = createMessageId("rag_ret");

    return new Promise<RagEvidenceCard[]>((resolve, reject) => {
      const onMessage = async (event: MessageEvent<RagWorkerOutgoing>) => {
        const msg = event.data;
        if (!msg || msg.id !== id) return;
        if (msg.type === "rpc_embed_request") {
          try {
            if (!params.router) {
              throw new Error("No KeyPoolRouter available for BYOK embeddings.");
            }
            const res = await params.router.embed(msg.texts);
            worker.postMessage({
              id,
              type: "rpc_embed_result",
              rpcId: msg.rpcId,
              vectors: res.embeddings,
            } satisfies RagWorkerIncoming);
          } catch (err) {
            worker.postMessage({
              id,
              type: "rpc_embed_result",
              rpcId: msg.rpcId,
              ...serializeWorkerRpcError(err),
            } satisfies RagWorkerIncoming);
          }
        } else if (msg.type === "retrieve_result") {
          worker.removeEventListener("message", onMessage);
          resolve(msg.cards);
        } else if (msg.type === "error") {
          worker.removeEventListener("message", onMessage);
          reject(deserializeWorkerRpcError(msg));
        }
      };

      worker.addEventListener("message", onMessage);
      worker.postMessage({
        id,
        type: "retrieve",
        query: params.query,
        topK: params.topK,
        blockTypes: params.blockTypes,
        expandCrossRef: params.expandCrossRef,
        promoteToParent: params.promoteToParent,
        maxEvidenceTokens: params.maxEvidenceTokens,
        mode: params.mode,
      } satisfies RagWorkerIncoming);
    });
  }

  cancel(): void {
    this.worker?.postMessage({
      id: createMessageId("rag_cancel"),
      type: "cancel",
    } satisfies RagWorkerIncoming);
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.fallbackStore = null;
  }
}

export async function runRlmViaSandboxWorker(params: {
  runId: string;
  doc: NormalizedDocument;
  topology: Topology;
  rubric: DomainRubricPack;
  router: KeyPoolRouter;
  ragClient?: RagWorkerClient;
  pyodideEnabled?: boolean;
  initialState?: RlmSessionState;
  onCheckpoint?: (state: RlmSessionState) => Promise<void> | void;
  onNodeTrace?: (trace: PipelineNodeTrace) => void;
  onFailover?: (events: FailoverEvent[]) => void;
  signal?: AbortSignal;
}): Promise<{
  state: RlmSessionState;
  summaryDraft: string;
  totalTokensIn: number;
  totalTokensOut: number;
}> {
  const planner = createRouterRlmPlanner({
    router: params.router,
    rubric: params.rubric,
    onNodeTrace: params.onNodeTrace,
    onFailover: params.onFailover,
  });

  const subExecutor: RlmSubCallExecutor = createRouterSubCallExecutor({
    router: params.router,
    doc: params.doc,
    rubric: params.rubric,
    onNodeTrace: params.onNodeTrace,
    onFailover: params.onFailover,
  });

  const searchRag = async (ragParams: {
    query: string;
    topK: number;
    blockTypes?: BlockType[];
  }): Promise<RagEvidenceCard[]> => {
    if (!params.ragClient) return [];
    return params.ragClient.retrieve({
      query: ragParams.query,
      topK: ragParams.topK,
      blockTypes: ragParams.blockTypes,
      expandCrossRef: true,
      router: params.router,
    });
  };

  if (!canUseWebWorkers()) {
    const _pyodideBridge = createPyodideBridge({
      enabled: Boolean(params.pyodideEnabled),
    });
    void _pyodideBridge.enabled;
    const res = await runRlmLoop({
      runId: params.runId,
      doc: params.doc,
      topology: params.topology,
      initialState: params.initialState,
      searchRag,
      decideNextAction: planner,
      executeSubCall: subExecutor,
      onCheckpoint: params.onCheckpoint,
      signal: params.signal,
    });
    return {
      state: res.state,
      summaryDraft: res.summaryDraft,
      totalTokensIn: res.totalTokensIn,
      totalTokensOut: res.totalTokensOut,
    };
  }

  const worker = new Worker(
    new URL("../workers/rlm-sandbox.worker.ts", import.meta.url),
    { type: "module" },
  );
  const id = createMessageId("rlm");

  const onAbort = () => {
    worker.postMessage({ id, type: "cancel" } satisfies RlmWorkerIncoming);
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = async (event: MessageEvent<RlmWorkerOutgoing>) => {
        const msg = event.data;
        if (!msg || msg.id !== id) return;

        if (msg.type === "rpc_planner_request") {
          try {
            const decision = await planner(msg.input);
            worker.postMessage({
              id,
              type: "rpc_planner_result",
              rpcId: msg.rpcId,
              decision,
            } satisfies RlmWorkerIncoming);
          } catch (err) {
            worker.postMessage({
              id,
              type: "rpc_planner_result",
              rpcId: msg.rpcId,
              ...serializeWorkerRpcError(err),
            } satisfies RlmWorkerIncoming);
          }
        } else if (msg.type === "rpc_subcall_request") {
          try {
            const response = await subExecutor(msg.request);
            worker.postMessage({
              id,
              type: "rpc_subcall_result",
              rpcId: msg.rpcId,
              response,
            } satisfies RlmWorkerIncoming);
          } catch (err) {
            worker.postMessage({
              id,
              type: "rpc_subcall_result",
              rpcId: msg.rpcId,
              ...serializeWorkerRpcError(err),
            } satisfies RlmWorkerIncoming);
          }
        } else if (msg.type === "rpc_rag_request") {
          try {
            const cards = await searchRag(msg.params);
            worker.postMessage({
              id,
              type: "rpc_rag_result",
              rpcId: msg.rpcId,
              cards,
            } satisfies RlmWorkerIncoming);
          } catch (err) {
            worker.postMessage({
              id,
              type: "rpc_rag_result",
              rpcId: msg.rpcId,
              ...serializeWorkerRpcError(err),
            } satisfies RlmWorkerIncoming);
          }
        } else if (msg.type === "checkpoint") {
          await params.onCheckpoint?.(msg.state);
        } else if (msg.type === "run_rlm_result") {
          resolve({
            state: msg.state,
            summaryDraft: msg.summaryDraft,
            totalTokensIn: msg.totalTokensIn,
            totalTokensOut: msg.totalTokensOut,
          });
        } else if (msg.type === "error") {
          reject(deserializeWorkerRpcError(msg));
        }
      };

      worker.onerror = (err) => {
        reject(new Error(err.message || "RLM sandbox worker error."));
      };

      worker.postMessage({
        id,
        type: "run_rlm",
        runId: params.runId,
        doc: params.doc,
        topology: params.topology,
        pyodideEnabled: Boolean(params.pyodideEnabled),
        initialState: params.initialState,
      } satisfies RlmWorkerIncoming);
    });
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    worker.terminate();
  }
}
