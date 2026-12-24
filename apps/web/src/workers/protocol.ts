import type {
  BlockType,
  FailoverEvent,
  InputFormat,
  NormalizedDocument,
  RagEvidenceCard,
  RagSnapshot,
  RlmAction,
  RlmSessionState,
  Topology,
} from "@opendeepreview/core/schemas";
import type {
  RlmPlannerDecision,
  RlmPlannerInput,
  RlmSubCallRequest,
  RlmSubCallResponse,
} from "@opendeepreview/core/rlm";

// ============================================================
// Ingest Worker Protocol
// ============================================================

export interface IngestWorkerFilePayload {
  data: ArrayBuffer | string;
  fileName: string;
  mimeType?: string;
  format?: InputFormat;
  title?: string;
}

export type IngestWorkerRequest =
  | {
      id: string;
      type: "ingest";
      files: IngestWorkerFilePayload[];
      bundleTitle?: string;
      bundleFileName?: string;
      docId?: string;
    };

export type IngestWorkerResponse =
  | {
      id: string;
      type: "progress";
      stage: string;
      message: string;
    }
  | {
      id: string;
      type: "result";
      doc: NormalizedDocument;
    }
  | {
      id: string;
      type: "error";
      error: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    };

// ============================================================
// RAG Worker Protocol
// ============================================================

export type RagWorkerEmbeddingMode = "bm25-only" | "local-transformers" | "byok-api";

export type RagWorkerIncoming =
  | {
      id: string;
      type: "build";
      doc: NormalizedDocument;
      embeddingMode: RagWorkerEmbeddingMode;
    }
  | {
      id: string;
      type: "restore";
      snapshot: RagSnapshot;
      sourceSpanMap: NormalizedDocument["sourceSpanMap"];
      embeddingMode?: RagWorkerEmbeddingMode;
    }
  | {
      id: string;
      type: "retrieve";
      query: string | string[];
      topK?: number;
      blockTypes?: BlockType[];
      expandCrossRef?: boolean;
      promoteToParent?: boolean;
      maxEvidenceTokens?: number;
      mode?: "hybrid" | "bm25";
    }
  | {
      id: string;
      type: "cancel";
    }
  | {
      id: string;
      type: "rpc_embed_result";
      rpcId: string;
      vectors?: number[][];
      error?: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    };

export type RagWorkerOutgoing =
  | {
      id: string;
      type: "progress";
      stage: string;
      progress: number;
      message: string;
    }
  | {
      id: string;
      type: "rpc_embed_request";
      rpcId: string;
      texts: string[];
    }
  | {
      id: string;
      type: "build_result";
      snapshot: RagSnapshot;
    }
  | {
      id: string;
      type: "restore_result";
      ok: true;
    }
  | {
      id: string;
      type: "retrieve_result";
      cards: RagEvidenceCard[];
    }
  | {
      id: string;
      type: "error";
      error: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    };

// ============================================================
// RLM Sandbox Worker Protocol (Strictly Isolated — Zero Keys/DB/DOM/Network)
// ============================================================

export type RlmWorkerIncoming =
  | {
      id: string;
      type: "run_rlm";
      runId: string;
      doc: NormalizedDocument;
      topology: Topology;
      maxDepth?: number;
      maxIterations?: number;
      maxSubCalls?: number;
      pyodideEnabled?: boolean;
      initialState?: RlmSessionState;
    }
  | {
      id: string;
      type: "exec_tool";
      doc: NormalizedDocument;
      action: RlmAction;
    }
  | {
      id: string;
      type: "cancel";
    }
  | {
      id: string;
      type: "rpc_planner_result";
      rpcId: string;
      decision?: RlmPlannerDecision;
      error?: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    }
  | {
      id: string;
      type: "rpc_subcall_result";
      rpcId: string;
      response?: RlmSubCallResponse;
      error?: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    }
  | {
      id: string;
      type: "rpc_rag_result";
      rpcId: string;
      cards?: RagEvidenceCard[];
      error?: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    };

export type RlmWorkerOutgoing =
  | {
      id: string;
      type: "rpc_planner_request";
      rpcId: string;
      input: RlmPlannerInput;
    }
  | {
      id: string;
      type: "rpc_subcall_request";
      rpcId: string;
      request: RlmSubCallRequest;
    }
  | {
      id: string;
      type: "rpc_rag_request";
      rpcId: string;
      params: {
        query: string;
        topK: number;
        blockTypes?: BlockType[];
      };
    }
  | {
      id: string;
      type: "checkpoint";
      state: RlmSessionState;
    }
  | {
      id: string;
      type: "run_rlm_result";
      state: RlmSessionState;
      summaryDraft: string;
      totalTokensIn: number;
      totalTokensOut: number;
    }
  | {
      id: string;
      type: "exec_tool_result";
      ok: boolean;
      data: unknown;
      summary: string;
    }
  | {
      id: string;
      type: "error";
      error: string;
      errorCode?: "ALL_KEYS_EXHAUSTED";
      earliestCooldownUntilMs?: number;
      failoverEvents?: FailoverEvent[];
    };
