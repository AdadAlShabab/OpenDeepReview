import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AllKeysExhaustedError, type FetchLike } from "@opendeepreview/core/providers";
import { createBm25OnlyEmbedder, HybridRagStore } from "@opendeepreview/core/rag";
import { getRubricPack } from "@opendeepreview/core/rubrics";
import type {
  NormalizedDocument,
  PipelineCheckpoint,
  ProviderKeyEntry,
  RagEvidenceCard,
  RagSnapshot,
  ReviewResult,
} from "@opendeepreview/core/schemas";
import { App } from "../src/App.js";
import {
  clearSessionKeys,
  db,
  exportEncryptedBackup,
  hasEncryptedVault,
  saveVaultKeys,
  saveVaultMeta,
  unlockVaultKeys,
} from "../src/db/index.js";
import {
  askDocumentRagQuestion,
  createKeyPoolEntry,
  executeOrResumeReview,
  executeVersionDiff,
  buildKeyPoolRouter,
} from "../src/state/review-coordinator.js";
import { RagWorkerClient, runRlmViaSandboxWorker } from "../src/state/worker-clients.js";
import type { RlmWorkerIncoming, RlmWorkerOutgoing } from "../src/workers/protocol.js";
import { createRlmSandboxMessageHandler } from "../src/workers/rlm-sandbox.worker.js";
import { bindInMemoryTablesToRealDb, createInMemoryDb } from "./in-memory-db.js";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const originalWorker = globalThis.Worker;

function makeDoc(overrides?: Partial<NormalizedDocument>): NormalizedDocument {
  return {
    docId: "doc_coord_1",
    versionNumber: 1,
    sha256: "sha_coord_1",
    title: "Sparse Routing Paper",
    format: "markdown",
    fileName: "paper.md",
    byteSize: 400,
    lineCount: 8,
    estimatedTokens: 300,
    rawText: "# Introduction\nSparse routing improves efficiency.\n# Method\nTop-2 gating.",
    markdownIR: [
      "# Introduction",
      "Sparse routing improves efficiency across layers.",
      "",
      "# Method",
      "We use top-2 gating with auxiliary balance loss.",
    ].join("\n"),
    sourceSpanMap: [],
    sections: [
      {
        sectionId: "sec_1",
        title: "Introduction",
        level: 1,
        mdStartLine: 1,
        mdEndLine: 3,
        tokenEstimate: 30,
        densityScore: 0.1,
      },
      {
        sectionId: "sec_2",
        title: "Method",
        level: 1,
        mdStartLine: 4,
        mdEndLine: 5,
        tokenEstimate: 30,
        densityScore: 0.1,
      },
    ],
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    createdAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

function makeKey(overrides?: Partial<ProviderKeyEntry>): ProviderKeyEntry {
  const base = createKeyPoolEntry({
    provider: "openrouter",
    apiKey: "sk-or-test-key",
    label: "Test OR",
    model: "openrouter/free",
  });
  return {
    ...base,
    ...overrides,
  };
}

async function makeRealSnapshot(
  doc: NormalizedDocument,
  embeddingMode: RagSnapshot["embeddingMode"],
): Promise<RagSnapshot> {
  const store = await HybridRagStore.build({
    doc,
    embedder: createBm25OnlyEmbedder(),
  });
  const snap = store.serializeSnapshot();
  return {
    ...snap,
    embeddingMode,
  };
}

beforeEach(() => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: originalFetch,
  });
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    writable: true,
    value: originalXhr,
  });
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    writable: true,
    value: originalWorker,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: originalFetch,
  });
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    writable: true,
    value: originalXhr,
  });
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    writable: true,
    value: originalWorker,
  });
});

describe("Review Coordinator: Worker-backed Hybrid RAG & Lifecycle", () => {
  it("delegates askDocumentRagQuestion to ragClient.retrieve, rebuilds on embeddingMode mismatch, and disposes on success & error", async () => {
    const testDb = createInMemoryDb();
    const doc = makeDoc();
    const cachedBm25Snapshot = await makeRealSnapshot(doc, "bm25-only");
    await testDb.ragIndexes.put({
      docSha256: doc.sha256,
      snapshot: cachedBm25Snapshot,
      updatedAt: new Date().toISOString(),
    });

    const rebuiltVectorSnapshot = await makeRealSnapshot(doc, "local-transformers");
    const fakeCard: RagEvidenceCard = {
      chunkId: "chunk_1",
      score: 0.95,
      vectorScore: 0.91,
      bm25Score: 0.82,
      expandedViaCrossRef: false,
      sectionPath: "Method",
      blockType: "prose",
      excerpt: "We use top-2 gating with auxiliary balance loss.",
      mdStartLine: 4,
      mdEndLine: 5,
    };

    const buildSpy = vi
      .spyOn(RagWorkerClient.prototype, "buildIndex")
      .mockResolvedValue(rebuiltVectorSnapshot);
    const restoreSpy = vi
      .spyOn(RagWorkerClient.prototype, "restoreSnapshot")
      .mockResolvedValue(undefined);
    const retrieveSpy = vi
      .spyOn(RagWorkerClient.prototype, "retrieve")
      .mockResolvedValue([fakeCard]);
    const disposeSpy = vi
      .spyOn(RagWorkerClient.prototype, "dispose")
      .mockImplementation(() => undefined);

    const mockFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          id: "chat_1",
          choices: [{ message: { content: "Uses top-2 gating [Evidence 1]." } }],
          usage: { prompt_tokens: 40, completion_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // 1. Cached snapshot is bm25-only, requested is local-transformers -> must REBUILD, not restore
    const answer1 = await askDocumentRagQuestion({
      doc,
      question: "What gating is used?",
      keys: [makeKey()],
      embeddingMode: "local-transformers",
      fetchImpl: mockFetch,
      targetDb: testDb,
    });

    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledWith(
      expect.objectContaining({ embeddingMode: "local-transformers" }),
    );
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "What gating is used?",
        topK: 5,
        expandCrossRef: true,
        promoteToParent: true,
        maxEvidenceTokens: 3200,
      }),
    );
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(answer1.answerMarkdown).toContain("top-2 gating");
    expect(answer1.evidence).toEqual([fakeCard]);

    const updatedRecord = await testDb.ragIndexes.get(doc.sha256);
    expect(updatedRecord?.snapshot.embeddingMode).toBe("local-transformers");

    // 2. Now cached snapshot matches local-transformers -> must RESTORE, not rebuild
    buildSpy.mockClear();
    restoreSpy.mockClear();
    retrieveSpy.mockClear();
    disposeSpy.mockClear();

    const failingFetch: FetchLike = async () =>
      new Response("Bad Request", { status: 400 });

    await expect(
      askDocumentRagQuestion({
        doc,
        question: "What gating is used?",
        keys: [makeKey()],
        embeddingMode: "local-transformers",
        fetchImpl: failingFetch,
        targetDb: testDb,
      }),
    ).rejects.toThrow();

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(buildSpy).not.toHaveBeenCalled();
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    // Must still dispose ragClient even when LLM call errors!
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("delegates executeOrResumeReview and executeVersionDiff retrieval to ragClient.retrieve and always disposes ragClient", async () => {
    const testDb = createInMemoryDb();
    const doc = makeDoc();
    const snapshot = await makeRealSnapshot(doc, "local-transformers");
    await testDb.ragIndexes.put({
      docSha256: doc.sha256,
      snapshot,
      updatedAt: new Date().toISOString(),
    });

    const card: RagEvidenceCard = {
      chunkId: "c_worker",
      score: 0.9,
      expandedViaCrossRef: false,
      sectionPath: "Method",
      blockType: "prose",
      excerpt: "We use top-2 gating with auxiliary balance loss.",
      mdStartLine: 4,
      mdEndLine: 5,
    };

    const restoreSpy = vi
      .spyOn(RagWorkerClient.prototype, "restoreSnapshot")
      .mockResolvedValue(undefined);
    const retrieveSpy = vi
      .spyOn(RagWorkerClient.prototype, "retrieve")
      .mockResolvedValue([card]);
    const disposeSpy = vi
      .spyOn(RagWorkerClient.prototype, "dispose")
      .mockImplementation(() => undefined);

    const mockFetch: FetchLike = async (_url, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const hasJson = bodyStr.includes("response_format");
      if (
        hasJson &&
        (bodyStr.includes("Compare the v1 open review comment") ||
          bodyStr.includes("PARTIALLY_RESOLVED"))
      ) {
        return new Response(
          JSON.stringify({
            id: "c_diff",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: "RESOLVED",
                    confidence: 0.95,
                    evidenceQuote: "We use top-2 gating with auxiliary balance loss.",
                    explanation: "Resolved in v2.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 15 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        hasJson &&
        (bodyStr.includes("strictly for NEW issues introduced in v2") ||
          bodyStr.includes("newIssues"))
      ) {
        return new Response(
          JSON.stringify({
            id: "c_delta",
            choices: [{ message: { content: JSON.stringify({ newIssues: [] }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (hasJson && bodyStr.includes("findings")) {
        return new Response(
          JSON.stringify({
            id: "c_scout",
            choices: [{ message: { content: JSON.stringify({ findings: [] }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (hasJson) {
        return new Response(
          JSON.stringify({
            id: "c_rev",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    comments: [
                      {
                        severity: "MAJOR",
                        category: "methodology",
                        summary: "Missing balance loss coefficient",
                        bodyMarkdown: "Specify alpha for auxiliary balance loss.",
                        quoteExact: "We use top-2 gating with auxiliary balance loss.",
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 25 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "c_synth",
          choices: [{ message: { content: "# Summary\nChecked." } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const reviewResult: ReviewResult = await executeOrResumeReview({
      doc,
      keys: [makeKey()],
      topology: "LOW",
      domainProfile: "academic-ml",
      requestedContextMode: "RAG",
      embeddingMode: "local-transformers",
      fetchImpl: mockFetch,
      targetDb: testDb,
    });

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalled();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(reviewResult.anchoredComments).toHaveLength(1);

    // Now test executeVersionDiff delegates to ragClient.retrieve and disposes on both success & error
    retrieveSpy.mockClear();
    disposeSpy.mockClear();
    const buildSpy = vi
      .spyOn(RagWorkerClient.prototype, "buildIndex")
      .mockResolvedValue(await makeRealSnapshot(doc, "bm25-only"));

    const v2Doc = makeDoc({
      docId: "doc_coord_2",
      versionNumber: 2,
      sha256: "sha_coord_2",
    });

    const diffRes = await executeVersionDiff({
      v1Doc: doc,
      v1Review: reviewResult,
      v2Doc,
      keys: [makeKey()],
      triages: [],
      fetchImpl: mockFetch,
      targetDb: testDb,
    });

    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(diffRes.items).toHaveLength(1);
    expect(diffRes.summary.resolved).toBe(1);

    disposeSpy.mockClear();
    const errorFetch: FetchLike = async () =>
      new Response("Bad Request", { status: 400 });

    await expect(
      executeVersionDiff({
        v1Doc: doc,
        v1Review: reviewResult,
        v2Doc,
        keys: [makeKey()],
        triages: [],
        fetchImpl: errorFetch,
        targetDb: testDb,
      }),
    ).rejects.toThrow();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Review Coordinator & RLM Worker RPC: AllKeysExhaustedError & pyodideEnabled", () => {
  function installMockRlmWorker(capturedIncoming: RlmWorkerIncoming[]) {
    class MockRlmWorker {
      onmessage: ((event: MessageEvent<RlmWorkerOutgoing>) => void) | null = null;
      onerror: ((err: ErrorEvent) => void) | null = null;
      private readonly handler: (msg: RlmWorkerIncoming) => Promise<void>;

      constructor(_url: URL, _opts?: WorkerOptions) {
        this.handler = createRlmSandboxMessageHandler((outMsg) => {
          queueMicrotask(() => {
            this.onmessage?.({ data: outMsg } as MessageEvent<RlmWorkerOutgoing>);
          });
        });
      }

      postMessage(msg: RlmWorkerIncoming): void {
        capturedIncoming.push(msg);
        void this.handler(msg);
      }

      terminate(): void {}
    }

    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      writable: true,
      value: MockRlmWorker,
    });
  }

  it("propagates AllKeysExhaustedError (earliestCooldownUntilMs) across RLM Worker RPC and wires pyodideEnabled", async () => {
    const capturedIncoming: RlmWorkerIncoming[] = [];
    installMockRlmWorker(capturedIncoming);

    const doc = makeDoc({ estimatedTokens: 200_000 });
    const rubric = getRubricPack("academic-ml")!;
    let callNum = 0;

    // 1st call (planner): returns a sub_call action
    // 2nd call (sub_call): returns 429 with Retry-After: 45 -> router throws AllKeysExhaustedError
    const fetch429OnSubCall: FetchLike = async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            id: "plan_1",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    tool: "sub_call",
                    role: "reviewer",
                    reasoningTier: "standard",
                    instruction: "Check method section",
                    sliceRef: { startLine: 1, endLine: 5 },
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 15 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Rate limit exceeded", {
        status: 429,
        headers: { "Retry-After": "45" },
      });
    };

    const router = buildKeyPoolRouter({
      keys: [makeKey()],
      fetchImpl: fetch429OnSubCall,
    });

    const beforeMs = Date.now();
    let caught: unknown;
    try {
      await runRlmViaSandboxWorker({
        runId: "run_rpc_429",
        doc,
        topology: "LOW",
        rubric,
        router,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AllKeysExhaustedError);
    const exhausted = caught as AllKeysExhaustedError;
    expect(exhausted.earliestCooldownUntilMs).toBeDefined();
    expect(exhausted.earliestCooldownUntilMs!).toBeGreaterThanOrEqual(
      beforeMs + 40_000,
    );

    const runMsg = capturedIncoming.find((m) => m.type === "run_rlm");
    expect(runMsg).toBeDefined();
    if (runMsg && runMsg.type === "run_rlm") {
      // Default pyodideEnabled is strictly false
      expect(runMsg.pyodideEnabled).toBe(false);
    }

    const subResultMsg = capturedIncoming.find(
      (m) => m.type === "rpc_subcall_result",
    );
    expect(subResultMsg).toBeDefined();
    if (subResultMsg && subResultMsg.type === "rpc_subcall_result") {
      expect(subResultMsg.errorCode).toBe("ALL_KEYS_EXHAUSTED");
      expect(subResultMsg.earliestCooldownUntilMs).toBe(
        exhausted.earliestCooldownUntilMs,
      );
    }
  });

  it("transitions executeOrResumeReview to PAUSED_QUOTA with nextResumeAfter on RLM AllKeysExhaustedError and wires pyodideEnabled", async () => {
    const capturedIncoming: RlmWorkerIncoming[] = [];
    installMockRlmWorker(capturedIncoming);

    const testDb = createInMemoryDb();
    const doc = makeDoc({ estimatedTokens: 200_000 });
    const snapshot = await makeRealSnapshot(doc, "bm25-only");
    await testDb.ragIndexes.put({
      docSha256: doc.sha256,
      snapshot,
      updatedAt: new Date().toISOString(),
    });

    // Mock RagWorkerClient so Worker mock only handles RLM sandbox worker
    vi.spyOn(RagWorkerClient.prototype, "restoreSnapshot").mockResolvedValue(
      undefined,
    );
    vi.spyOn(RagWorkerClient.prototype, "retrieve").mockResolvedValue([]);
    const disposeSpy = vi
      .spyOn(RagWorkerClient.prototype, "dispose")
      .mockImplementation(() => undefined);

    let callNum = 0;
    const fetch429OnSubCall: FetchLike = async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            id: "plan_1",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    tool: "sub_call",
                    role: "reviewer",
                    reasoningTier: "standard",
                    instruction: "Inspect intro",
                    sliceRef: { startLine: 1, endLine: 3 },
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    };

    const savedCheckpoints: PipelineCheckpoint[] = [];
    const result = await executeOrResumeReview({
      doc,
      keys: [makeKey()],
      topology: "LOW",
      domainProfile: "academic-ml",
      requestedContextMode: "RLM",
      embeddingMode: "bm25-only",
      pyodideEnabled: true,
      fetchImpl: fetch429OnSubCall,
      targetDb: testDb,
      onCheckpointSaved: (cp) => savedCheckpoints.push(cp),
    });

    expect(result.status).toBe("PAUSED");
    expect(result.contextModeUsed).toBe("RLM");
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    const lastCp = savedCheckpoints[savedCheckpoints.length - 1];
    expect(lastCp.stage).toBe("PAUSED_QUOTA");
    expect(lastCp.nextResumeAfter).toBeDefined();
    expect(Number.isNaN(Date.parse(lastCp.nextResumeAfter!))).toBe(false);

    const storedCp = await testDb.checkpoints.get(lastCp.runId);
    expect(storedCp?.checkpoint.stage).toBe("PAUSED_QUOTA");
    expect(storedCp?.checkpoint.nextResumeAfter).toBe(lastCp.nextResumeAfter);

    const runMsg = capturedIncoming.find((m) => m.type === "run_rlm");
    expect(runMsg && runMsg.type === "run_rlm" ? runMsg.pyodideEnabled : undefined).toBe(true);
  });
});

describe("SettingsModal: Locked-Vault Encrypted Backup Restore", () => {
  beforeEach(() => {
    bindInMemoryTablesToRealDb(db);
    clearSessionKeys();
  });

  it("restores keys cleanly without throwing when keyStorageMode is vault and vault is locked", async () => {
    const keyToBackup = makeKey({ label: "Vault Restored Key", apiKey: "sk-or-vault-restore" });
    const sourceDb = createInMemoryDb();
    const backupEnvelope = await exportEncryptedBackup("backup-secret-pass", {
      includeKeys: true,
      unlockedKeys: [keyToBackup],
      targetDb: sourceDb,
      iterations: 100_000,
    });

    // Configure target db in locked vault mode (vault exists, but no passphrase in memory)
    await saveVaultKeys([makeKey({ label: "Old Locked Key" })], "old-vault-pass", db, 100_000);
    await saveVaultMeta({ keyStorageMode: "vault" }, db);
    expect(await hasEncryptedVault(db)).toBe(true);

    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
        )}
      />,
    );

    const pill = await screen.findByTestId("key-pool-pill");
    fireEvent.click(pill);

    const dialog = await screen.findByRole("dialog", {
      name: /Key Pool, Privacy & Vault Settings/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Unlock Vault/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Backup passphrase"), {
      target: { value: "backup-secret-pass" },
    });

    const fileInput = dialog.querySelector(
      'input[type="file"][accept=".json,.odr-backup.json"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const backupFile = new File(
      [JSON.stringify(backupEnvelope)],
      "test.odr-backup.json",
      { type: "application/json" },
    );
    Object.defineProperty(backupFile, "text", {
      value: async () => JSON.stringify(backupEnvelope),
    });

    fireEvent.change(fileInput, { target: { files: [backupFile] } });

    await waitFor(() => {
      expect(
        screen.getByText(/Restored 0 doc\(s\), 0 review\(s\), 0 triage item\(s\), 1 key\(s\)/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Vault Restored Key")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unlock Vault/i })).not.toBeInTheDocument();

    const decryptedVaultKeys = await unlockVaultKeys("backup-secret-pass", db);
    expect(decryptedVaultKeys).toHaveLength(1);
    expect(decryptedVaultKeys[0].label).toBe("Vault Restored Key");
  });
});
