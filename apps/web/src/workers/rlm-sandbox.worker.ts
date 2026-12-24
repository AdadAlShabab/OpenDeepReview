/// <reference lib="webworker" />
import {
  createPyodideBridge,
  RlmSandboxEnvironment,
  runRlmLoop,
  type RlmPlannerDecision,
  type RlmSubCallResponse,
} from "@opendeepreview/core/rlm";
import type { FailoverEvent, RagEvidenceCard } from "@opendeepreview/core/schemas";
import type {
  RlmWorkerIncoming,
  RlmWorkerOutgoing,
} from "./protocol.js";

/**
 * STRICT ISOLATION GUARD:
 * - Zero imports of Dexie, IndexedDB, DOM, or API keys.
 * - Immediately shadows `globalThis.fetch` and `globalThis.XMLHttpRequest`
 *   to prevent any network exfiltration from inside the RLM worker.
 */
export function installRlmNetworkSandboxLock(
  target: typeof globalThis = globalThis,
): void {
  const blockedNetworkError = () => {
    throw new Error("Network access blocked inside RLM sandbox");
  };

  Object.defineProperty(target, "fetch", {
    configurable: true,
    writable: true,
    value: () => Promise.reject(new Error("Network access blocked inside RLM sandbox")),
  });

  Object.defineProperty(target, "XMLHttpRequest", {
    configurable: true,
    writable: true,
    value: class BlockedXMLHttpRequest {
      constructor() {
        blockedNetworkError();
      }
      open(): void {
        blockedNetworkError();
      }
      send(): void {
        blockedNetworkError();
      }
    },
  });
}

installRlmNetworkSandboxLock(globalThis);

class SandboxAllKeysExhaustedError extends Error {
  readonly code = "ALL_KEYS_EXHAUSTED" as const;
  readonly earliestCooldownUntilMs: number | undefined;
  readonly failoverEvents: FailoverEvent[];

  constructor(
    message: string,
    earliestCooldownUntilMs?: number,
    failoverEvents: FailoverEvent[] = [],
  ) {
    super(message);
    this.name = "SandboxAllKeysExhaustedError";
    this.earliestCooldownUntilMs = earliestCooldownUntilMs;
    this.failoverEvents = failoverEvents;
  }
}

type PendingRpc<T> = {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
};

const pendingPlannerRpcs = new Map<string, PendingRpc<RlmPlannerDecision>>();
const pendingSubCallRpcs = new Map<string, PendingRpc<RlmSubCallResponse>>();
const pendingRagRpcs = new Map<string, PendingRpc<RagEvidenceCard[]>>();
let activeAbortController: AbortController | null = null;

function createRpcId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createRlmSandboxMessageHandler(
  postFn: (msg: RlmWorkerOutgoing) => void,
) {
  return async (msg: RlmWorkerIncoming): Promise<void> => {
    if (!msg) return;

    if (msg.type === "cancel") {
      activeAbortController?.abort();
      for (const [id, p] of pendingPlannerRpcs) {
        p.reject(new Error("RLM worker cancelled."));
        pendingPlannerRpcs.delete(id);
      }
      for (const [id, p] of pendingSubCallRpcs) {
        p.reject(new Error("RLM worker cancelled."));
        pendingSubCallRpcs.delete(id);
      }
      for (const [id, p] of pendingRagRpcs) {
        p.reject(new Error("RLM worker cancelled."));
        pendingRagRpcs.delete(id);
      }
      return;
    }

    if (msg.type === "rpc_planner_result") {
      const pending = pendingPlannerRpcs.get(msg.rpcId);
      if (!pending) return;
      pendingPlannerRpcs.delete(msg.rpcId);
      if (msg.error || !msg.decision) {
        if (msg.errorCode === "ALL_KEYS_EXHAUSTED") {
          pending.reject(
            new SandboxAllKeysExhaustedError(
              msg.error ?? "All eligible API keys are exhausted.",
              msg.earliestCooldownUntilMs,
              msg.failoverEvents,
            ),
          );
        } else {
          pending.reject(new Error(msg.error ?? "Missing planner decision."));
        }
      } else {
        pending.resolve(msg.decision);
      }
      return;
    }

    if (msg.type === "rpc_subcall_result") {
      const pending = pendingSubCallRpcs.get(msg.rpcId);
      if (!pending) return;
      pendingSubCallRpcs.delete(msg.rpcId);
      if (msg.error || !msg.response) {
        if (msg.errorCode === "ALL_KEYS_EXHAUSTED") {
          pending.reject(
            new SandboxAllKeysExhaustedError(
              msg.error ?? "All eligible API keys are exhausted.",
              msg.earliestCooldownUntilMs,
              msg.failoverEvents,
            ),
          );
        } else {
          pending.reject(new Error(msg.error ?? "Missing sub_call response."));
        }
      } else {
        pending.resolve(msg.response);
      }
      return;
    }

    if (msg.type === "rpc_rag_result") {
      const pending = pendingRagRpcs.get(msg.rpcId);
      if (!pending) return;
      pendingRagRpcs.delete(msg.rpcId);
      if (msg.error || !msg.cards) {
        if (msg.errorCode === "ALL_KEYS_EXHAUSTED") {
          pending.reject(
            new SandboxAllKeysExhaustedError(
              msg.error ?? "All eligible API keys are exhausted.",
              msg.earliestCooldownUntilMs,
              msg.failoverEvents,
            ),
          );
        } else {
          pending.reject(new Error(msg.error ?? "Missing RAG evidence cards."));
        }
      } else {
        pending.resolve(msg.cards);
      }
      return;
    }

    if (msg.type === "exec_tool") {
      try {
        const env = new RlmSandboxEnvironment({
          doc: msg.doc,
          searchRag: (params) =>
            new Promise<RagEvidenceCard[]>((resolve, reject) => {
              const rpcId = createRpcId("rag");
              pendingRagRpcs.set(rpcId, { resolve, reject });
              postFn({
                id: msg.id,
                type: "rpc_rag_request",
                rpcId,
                params,
              });
            }),
        });
        const result = await env.executeLocalTool(msg.action);
        postFn({
          id: msg.id,
          type: "exec_tool_result",
          ok: result.ok,
          data: result.data,
          summary: result.summary,
        });
      } catch (err) {
        if (err instanceof SandboxAllKeysExhaustedError) {
          postFn({
            id: msg.id,
            type: "error",
            error: err.message,
            errorCode: "ALL_KEYS_EXHAUSTED",
            earliestCooldownUntilMs: err.earliestCooldownUntilMs,
            failoverEvents: err.failoverEvents,
          });
        } else {
          postFn({
            id: msg.id,
            type: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }

    if (msg.type === "run_rlm") {
      activeAbortController = new AbortController();
      // Keep opt-in Pyodide bridge disabled unless explicitly configured by user
      const _pyodideBridge = createPyodideBridge({
        enabled: Boolean(msg.pyodideEnabled),
      });
      void _pyodideBridge.enabled;
      try {
        const result = await runRlmLoop({
          runId: msg.runId,
          doc: msg.doc,
          topology: msg.topology,
          maxDepth: msg.maxDepth,
          maxIterations: msg.maxIterations,
          maxSubCalls: msg.maxSubCalls,
          initialState: msg.initialState,
          signal: activeAbortController.signal,
          searchRag: (params) =>
            new Promise<RagEvidenceCard[]>((resolve, reject) => {
              const rpcId = createRpcId("rag");
              pendingRagRpcs.set(rpcId, { resolve, reject });
              postFn({
                id: msg.id,
                type: "rpc_rag_request",
                rpcId,
                params,
              });
            }),
          decideNextAction: (input) =>
            new Promise<RlmPlannerDecision>((resolve, reject) => {
              const rpcId = createRpcId("plan");
              pendingPlannerRpcs.set(rpcId, { resolve, reject });
              postFn({
                id: msg.id,
                type: "rpc_planner_request",
                rpcId,
                input,
              });
            }),
          executeSubCall: (request) =>
            new Promise<RlmSubCallResponse>((resolve, reject) => {
              const rpcId = createRpcId("sub");
              pendingSubCallRpcs.set(rpcId, { resolve, reject });
              postFn({
                id: msg.id,
                type: "rpc_subcall_request",
                rpcId,
                request,
              });
            }),
          onCheckpoint: (state) => {
            postFn({
              id: msg.id,
              type: "checkpoint",
              state,
            });
          },
        });

        postFn({
          id: msg.id,
          type: "run_rlm_result",
          state: result.state,
          summaryDraft: result.summaryDraft,
          totalTokensIn: result.totalTokensIn,
          totalTokensOut: result.totalTokensOut,
        });
      } catch (err) {
        if (err instanceof SandboxAllKeysExhaustedError) {
          postFn({
            id: msg.id,
            type: "error",
            error: err.message,
            errorCode: "ALL_KEYS_EXHAUSTED",
            earliestCooldownUntilMs: err.earliestCooldownUntilMs,
            failoverEvents: err.failoverEvents,
          });
        } else {
          postFn({
            id: msg.id,
            type: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  };
}

if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  const handler = createRlmSandboxMessageHandler((msg) => {
    self.postMessage(msg);
  });
  self.addEventListener("message", (event: MessageEvent<RlmWorkerIncoming>) => {
    void handler(event.data);
  });
}
