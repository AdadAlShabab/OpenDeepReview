import { describe, expect, it } from "vitest";
import { estimateTokens, ingestDocument } from "../src/ingest/index.js";
import { createBm25OnlyEmbedder, HybridRagStore } from "../src/rag/index.js";
import {
  buildDocumentMap,
  createDisabledPyodideBridge,
  createPyodideBridge,
  createRouterRlmPlanner,
  createRouterSubCallExecutor,
  RLM_ROOT_PROMPT_MAX_TOKENS,
  RLM_TOPOLOGY_MAX_ITERATIONS,
  RlmSandboxEnvironment,
  runRlmLoop,
  type RlmSubCallRequest,
} from "../src/rlm/index.js";
import { KeyPoolRouter } from "../src/providers/index.js";
import { getRubricPack } from "../src/rubrics/index.js";
import type {
  NormalizedDocument,
  PipelineNodeTrace,
  ProviderKeyEntry,
  RlmAction,
  RlmSessionState,
} from "../src/schemas/index.js";

function makeSyntheticLongDoc(totalTargetTokens = 520_000): {
  doc: NormalizedDocument;
  capLineEarly: number;
  capLineLate: number;
} {
  // ~200 chars per filler line -> ~50 tokens per line -> ~10,400 lines for 520k tokens
  const fillerUnit =
    "Section clause boilerplate concerning operational governance, regional compliance audits, and standard warranty procedures across participating corporate subsidiaries. ";
  const lines: string[] = [
    "# Master Services Agreement — Global Enterprise Schedule",
    "",
    "## 1. Definitions and Scope",
    'In this Agreement, "Aggregate Liability Cap" means the maximum cumulative liability of Vendor.',
    "",
  ];

  const targetLines = Math.ceil((totalTargetTokens * 4) / fillerUnit.length);
  const earlyIdx = Math.floor(targetLines * 0.08);
  const lateIdx = Math.floor(targetLines * 0.87);

  let capLineEarly = 0;
  let capLineLate = 0;

  for (let i = 0; i < targetLines; i++) {
    if (i > 0 && i % 800 === 0) {
      lines.push(`## Section ${Math.floor(i / 800) + 2}. Operational Covenants ${i}`);
    }
    if (i === earlyIdx) {
      lines.push("## 2. Limitation of Liability");
      lines.push(
        "Section 2.4: Vendor Aggregate Liability Cap under this Agreement shall not exceed $2,000,000 (Two Million USD) in the aggregate.",
      );
      capLineEarly = lines.length;
    } else if (i === lateIdx) {
      lines.push("## 19. Exhibit B — Data Processing & Liability Override");
      lines.push(
        "Exhibit B Clause 19.2: Notwithstanding anything to the contrary, Vendor Aggregate Liability Cap is strictly limited to $250,000 (Two Hundred Fifty Thousand USD).",
      );
      capLineLate = lines.length;
    } else {
      lines.push(`Clause ${i + 1}: ${fillerUnit}`);
    }
  }

  const markdownIR = lines.join("\n");
  const sectionStarts: Array<{ title: string; level: number; line: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,3})\s+(.+)$/);
    if (m) {
      sectionStarts.push({ level: m[1].length, title: m[2], line: i + 1 });
    }
  }

  const sections = sectionStarts.map((s, idx) => {
    const next = sectionStarts[idx + 1];
    const mdEndLine = next ? next.line - 1 : lines.length;
    return {
      sectionId: `sec_${idx + 1}`,
      title: s.title,
      level: s.level,
      mdStartLine: s.line,
      mdEndLine,
      tokenEstimate: Math.ceil(((mdEndLine - s.line + 1) * 160) / 4),
      densityScore: 0.05,
    };
  });

  const doc: NormalizedDocument = {
    docId: "doc_500k_synthetic",
    versionNumber: 1,
    sha256: "synthetic500ksha",
    title: "Master Services Agreement — Global Enterprise Schedule",
    format: "markdown",
    fileName: "msa-500k.md",
    byteSize: markdownIR.length,
    lineCount: lines.length,
    estimatedTokens: estimateTokens(markdownIR),
    rawText: markdownIR,
    markdownIR,
    sourceSpanMap: [
      {
        mdStartLine: 1,
        mdEndLine: lines.length,
        location: {
          kind: "text",
          firstLine: 1,
          lastLine: lines.length,
          quotedLinePreview: lines[0],
        },
      },
    ],
    sections,
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: ["Aggregate Liability Cap"],
    labels: ["Section 2.4", "Exhibit B"],
    createdAt: new Date().toISOString(),
  };

  return { doc, capLineEarly, capLineLate };
}

describe("RLM Sandbox Tools & Engine", () => {
  it("isolates sandbox without API keys/network/DOM and enforces read_span & grep_regex caps", async () => {
    const manyLines = Array.from({ length: 650 }, (_, i) =>
      i === 10
        ? "Line 11: target keyword ALPHA_CONST = 42"
        : `Line ${i + 1}: standard benchmark description text for testing.`,
    ).join("\n");

    const tableMd = [
      "# Financial Summary",
      "",
      "| Item | Q1 | Q2 | Total |",
      "| --- | --- | --- | --- |",
      "| Compute | 100 | 200 | 350 |",
      "",
      manyLines,
    ].join("\n");

    const doc = await ingestDocument({
      data: tableMd,
      fileName: "sandbox-test.md",
    });

    const ragStore = await HybridRagStore.build({
      doc,
      embedder: createBm25OnlyEmbedder(),
    });

    const env = new RlmSandboxEnvironment({
      doc,
      searchRag: async ({ query, topK, blockTypes }) =>
        ragStore.retrieveEvidence(query, { topK, blockTypes }),
    });

    // Zero API key / DOM / network exposure check
    expect(Object.keys(env)).not.toContain("apiKey");
    expect(Object.keys(env)).not.toContain("fetch");

    // read_span hard-capped at 400 lines
    const spanRes = await env.executeLocalTool({
      tool: "read_span",
      startLine: 1,
      endLine: 600,
    });
    expect(spanRes.ok).toBe(true);
    const spanData = spanRes.data as {
      startLine: number;
      endLine: number;
      truncated: boolean;
      tokenEstimate: number;
    };
    expect(spanData.endLine - spanData.startLine + 1).toBeLessThanOrEqual(400);
    expect(spanData.tokenEstimate).toBeLessThanOrEqual(4000);
    expect(spanData.truncated).toBe(true);

    // grep_regex rejects unsafe ReDoS nested quantifier patterns
    const unsafeGrep = await env.executeLocalTool({
      tool: "grep_regex",
      pattern: "(a+)+$",
      maxHits: 10,
    });
    expect(unsafeGrep.ok).toBe(false);

    // grep_regex caps at 50 hits
    const validGrep = await env.executeLocalTool({
      tool: "grep_regex",
      pattern: "standard benchmark",
      maxHits: 50,
    });
    expect(validGrep.ok).toBe(true);
    expect((validGrep.data as { hitsCount: number }).hitsCount).toBe(50);

    // calc_table_audit detects deterministic row sum mismatch
    const auditRes = await env.executeLocalTool({
      tool: "calc_table_audit",
      tableId: "table_1",
    });
    expect(auditRes.ok).toBe(true);
    expect((auditRes.data as { findingsCount: number }).findingsCount).toBe(1);

    // search_rag delegates cleanly via injected callback
    const ragRes = await env.executeLocalTool({
      tool: "search_rag",
      query: "ALPHA_CONST",
      topK: 3,
    });
    expect(ragRes.ok).toBe(true);
    expect((ragRes.data as { cardsCount: number }).cardsCount).toBeGreaterThan(0);

    // sub_call cannot execute inside local sandbox directly
    await expect(
      env.executeLocalTool({
        tool: "sub_call",
        role: "reviewer",
        instruction: "check",
        sliceRef: { startLine: 1, endLine: 5 },
        reasoningTier: "fast",
      }),
    ).rejects.toThrow(/delegated/i);
  });

  it("enforces maxDepth <= 3, maxIterations, maxSubCalls, SHA-256 cycle guard, and fast vs reviewer routing", async () => {
    const doc = await ingestDocument({
      data: "# Intro\nLine 2\nLine 3\n# Method\nLine 5\nLine 6\n",
      fileName: "bounds.md",
    });

    const recordedSubCalls: RlmSubCallRequest[] = [];
    const actions: RlmAction[] = [
      { tool: "list_sections", maxDepth: 2 },
      // Exact repeat -> must be blocked by SHA-256 cycle guard
      { tool: "list_sections", maxDepth: 2 },
      // Fast sub-call routing
      {
        tool: "sub_call",
        role: "summarizer",
        instruction: "Summarize intro quickly",
        sliceRef: { startLine: 1, endLine: 4 },
        reasoningTier: "fast",
      },
      // Map sub-calls with reviewer routing & concurrency cap
      {
        tool: "map_sub_calls",
        maxConcurrency: 2,
        items: [
          {
            id: "m1",
            role: "reviewer",
            instruction: "Check method assumptions",
            sliceRef: { startLine: 4, endLine: 6 },
            reasoningTier: "reasoning",
          },
          {
            id: "m2",
            role: "verifier",
            instruction: "Verify equations",
            sliceRef: { startLine: 4, endLine: 6 },
            reasoningTier: "standard",
          },
        ],
      },
      // Exceeds maxSubCalls=2 -> blocked
      {
        tool: "sub_call",
        role: "reviewer",
        instruction: "Extra sub call beyond budget",
        sliceRef: { startLine: 1, endLine: 6 },
        reasoningTier: "standard",
      },
      { tool: "finalize", summaryDraft: "Completed bounded review." },
    ];

    let stepIdx = 0;
    const res = await runRlmLoop({
      runId: "rlm_bounds",
      doc,
      topology: "LOW",
      maxDepth: 5, // Must clamp to <= 3
      maxIterations: 10,
      maxSubCalls: 2,
      decideNextAction: async () => {
        const action = actions[stepIdx++] ?? {
          tool: "finalize",
          summaryDraft: "Done",
        };
        return { action, tokensIn: 100, tokensOut: 40 };
      },
      executeSubCall: async (req) => {
        recordedSubCalls.push(req);
        return {
          summary: `Processed ${req.role}`,
          tokensIn: 50,
          tokensOut: 25,
          latencyMs: 5,
        };
      },
    });

    expect(res.state.maxDepth).toBe(3);
    expect(res.state.completed).toBe(true);
    expect(res.state.subCallsUsed).toBe(2);
    expect(res.state.trace[1].blockedReason).toBe("CYCLE_GUARD_DUPLICATE_ACTION");
    expect(res.state.trace[4].blockedReason).toBe("MAX_SUB_CALLS_EXCEEDED");

    // Verify fast vs reviewer/verifier routing
    expect(recordedSubCalls[0].targetRoleTag).toBe("fast");
    expect(recordedSubCalls[1].targetRoleTag).toBe("reviewer");
    // Ensure sliceText passed to sub_call is wrapped in <document_excerpt>
    expect(recordedSubCalls[0].sliceText).toContain("<document_excerpt>");

    // Verify topology maxIterations defaults
    expect(RLM_TOPOLOGY_MAX_ITERATIONS.LOW).toBe(4);
    expect(RLM_TOPOLOGY_MAX_ITERATIONS.MID).toBe(10);
    expect(RLM_TOPOLOGY_MAX_ITERATIONS.HIGH).toBe(18);
    expect(RLM_TOPOLOGY_MAX_ITERATIONS.EXTRA_HIGH).toBe(30);
  });

  it("checkpoints every step and resumes cleanly at iteration + 1 without re-running prior steps", async () => {
    const doc = await ingestDocument({
      data: "# Title\nAlpha\nBeta\nGamma\n",
      fileName: "resume.md",
    });

    const checkpoints: RlmSessionState[] = [];
    let callCount = 0;

    await expect(
      runRlmLoop({
        runId: "rlm_resume_test",
        doc,
        topology: "MID",
        onCheckpoint: (st) => {
          checkpoints.push(st);
        },
        decideNextAction: async (input) => {
          callCount += 1;
          if (input.iteration === 0) {
            return { action: { tool: "list_sections", maxDepth: 2 } };
          }
          if (input.iteration === 1) {
            return {
              action: {
                tool: "scratchpad_set",
                key: "phase1",
                value: "checked-sections",
              },
            };
          }
          throw new Error("Simulated worker interruption at iteration 2");
        },
        executeSubCall: async () => ({
          summary: "ok",
          tokensIn: 10,
          tokensOut: 10,
          latencyMs: 1,
        }),
      }),
    ).rejects.toThrow("Simulated worker interruption");

    expect(checkpoints).toHaveLength(2);
    const savedState = checkpoints[1];
    expect(savedState.iteration).toBe(2);
    expect(savedState.completed).toBe(false);
    expect(savedState.scratchpad.phase1).toBe("checked-sections");

    const resumedIterations: number[] = [];
    const resumed = await runRlmLoop({
      runId: "rlm_resume_test",
      doc,
      topology: "MID",
      initialState: savedState,
      decideNextAction: async (input) => {
        resumedIterations.push(input.iteration);
        if (input.iteration === 2) {
          return {
            action: {
              tool: "finalize",
              summaryDraft: `Resumed with ${input.documentMap.scratchpad.phase1}`,
            },
          };
        }
        return { action: { tool: "finalize", summaryDraft: "done" } };
      },
      executeSubCall: async () => ({
        summary: "ok",
        tokensIn: 10,
        tokensOut: 10,
        latencyMs: 1,
      }),
    });

    expect(callCount).toBe(3);
    expect(resumedIterations).toEqual([2]);
    expect(resumed.state.completed).toBe(true);
    expect(resumed.summaryDraft).toContain("checked-sections");
  });

  it("recalls planted 8% vs 87% contradiction in a 500k+ token document with root prompt < 16k tokens", async () => {
    const { doc, capLineEarly, capLineLate } = makeSyntheticLongDoc(520_000);
    expect(doc.estimatedTokens).toBeGreaterThan(500_000);

    const compactMap = buildDocumentMap(doc);
    expect(estimateTokens(JSON.stringify(compactMap))).toBeLessThan(6000);

    const rootPromptTokenCounts: number[] = [];
    let earlyHitLine = capLineEarly;
    let lateHitLine = capLineLate;

    const result = await runRlmLoop({
      runId: "rlm_500k_contradiction",
      doc,
      topology: "MID",
      maxIterations: 8,
      maxSubCalls: 6,
      decideNextAction: async (input) => {
        rootPromptTokenCounts.push(input.rootPromptTokens);
        expect(input.rootPromptTokens).toBeLessThan(RLM_ROOT_PROMPT_MAX_TOKENS);
        // Simulate 32k context window cap well respected
        expect(input.rootPromptTokens).toBeLessThan(16_000);

        if (input.iteration === 0) {
          return {
            action: {
              tool: "grep_regex",
              pattern: "Aggregate Liability Cap",
              maxHits: 10,
            },
          };
        }
        if (input.iteration === 1) {
          const parsed = JSON.parse(input.lastObservation) as {
            hits: Array<{ line: number; text: string }>;
          };
          const capHits = parsed.hits.filter((h) => h.text.includes("$"));
          expect(capHits.length).toBe(2);
          earlyHitLine = capHits[0].line;
          lateHitLine = capHits[1].line;
          return {
            action: {
              tool: "map_sub_calls",
              maxConcurrency: 2,
              items: [
                {
                  id: "cap_early",
                  role: "verifier",
                  instruction: "Extract exact liability cap amount from early clause",
                  sliceRef: {
                    startLine: Math.max(1, earlyHitLine - 2),
                    endLine: earlyHitLine + 2,
                  },
                  reasoningTier: "fast",
                },
                {
                  id: "cap_late",
                  role: "verifier",
                  instruction: "Extract exact liability cap amount from late exhibit",
                  sliceRef: {
                    startLine: Math.max(1, lateHitLine - 2),
                    endLine: lateHitLine + 2,
                  },
                  reasoningTier: "fast",
                },
              ],
            },
          };
        }
        if (input.iteration === 2) {
          return {
            action: {
              tool: "emit_comment",
              comment: {
                commentId: "c_cap_conflict",
                severity: "CRITICAL",
                category: "liability-cap-contradiction",
                summary: "Conflicting Aggregate Liability Cap ($2,000,000 vs $250,000)",
                bodyMarkdown: `Section 2.4 (line ${earlyHitLine}) sets Aggregate Liability Cap at $2,000,000 whereas Exhibit B Clause 19.2 (line ${lateHitLine}) limits it to $250,000.`,
                anchorStatus: "UNANCHORED",
                quoteHint: {
                  exact:
                    "Vendor Aggregate Liability Cap is strictly limited to $250,000",
                },
                sourceAgents: ["rlm:root"],
                skepticVerdict: "SKIPPED",
              },
            },
          };
        }
        return {
          action: {
            tool: "finalize",
            summaryDraft:
              "Detected critical liability cap contradiction between Section 2.4 ($2M) and Exhibit B ($250k).",
          },
        };
      },
      executeSubCall: async (req) => {
        if (req.sliceText.includes("$2,000,000")) {
          const updates: Record<string, string> = { earlyCap: "$2,000,000" };
          return {
            summary: "Early clause specifies $2,000,000 cap.",
            scratchpadUpdates: updates,
            tokensIn: 120,
            tokensOut: 30,
            latencyMs: 10,
          };
        }
        const updates: Record<string, string> = { lateCap: "$250,000" };
        return {
          summary: "Late Exhibit B specifies $250,000 cap.",
          scratchpadUpdates: updates,
          tokensIn: 120,
          tokensOut: 30,
          latencyMs: 10,
        };
      },
    });

    expect(result.state.completed).toBe(true);
    expect(Math.max(...rootPromptTokenCounts)).toBeLessThan(16_000);
    expect(result.emittedComments).toHaveLength(1);
    expect(result.emittedComments[0].severity).toBe("CRITICAL");
    expect(result.emittedComments[0].anchorStatus).toBe("EXACT");
    expect(result.state.scratchpad.earlyCap).toBe("$2,000,000");
    expect(result.state.scratchpad.lateCap).toBe("$250,000");
  });

  it("keeps Pyodide bridge opt-in and disabled unless explicitly enabled", async () => {
    const disabled = createDisabledPyodideBridge();
    expect(disabled.enabled).toBe(false);
    expect(disabled.isLoaded()).toBe(false);
    const res = await disabled.evaluateExpression("1 + 1");
    expect(res.ok).toBe(false);

    const enabled = createPyodideBridge({
      enabled: true,
      loadRuntime: async () => ({
        runPythonAsync: async (code: string) => (code === "2 + 2" ? 4 : null),
      }),
    });
    expect(enabled.isLoaded()).toBe(false);
    const okRes = await enabled.evaluateExpression("2 + 2");
    expect(okRes).toEqual({ ok: true, output: 4 });
    expect(enabled.isLoaded()).toBe(true);
  });

  it("avoids sub_call ID collisions on resume and caps oversized cumulative scratchpads under 16k root tokens", async () => {
    const doc = await ingestDocument({
      data: "# Section A\nLine 1\nLine 2\n# Section B\nLine 4\nLine 5\n",
      fileName: "scratch-resume.md",
    });

    // Build a huge scratchpad (120 keys x 500 chars = 60,000 chars ~ 15,000+ tokens)
    const hugeScratchpad: Record<string, string> = {};
    for (let i = 0; i < 120; i++) {
      hugeScratchpad[`fact_${i}`] = `Key finding #${i}: ` + "detail ".repeat(70);
    }

    const traces: PipelineNodeTrace[] = [];
    const key: ProviderKeyEntry = {
      id: "k_rlm_id",
      provider: "openrouter",
      label: "RLM Test",
      apiKey: "sk-test",
      model: "openrouter/free",
      capabilities: {
        jsonSchema: true,
        thinking: false,
        vision: false,
        maxContextTokens: 128_000,
        maxOutputTokens: 4096,
      },
      limits: { rpm: 100, tpm: 1_000_000, rpd: 1000 },
      priority: 1,
      privacyTier: "ZERO_RETENTION",
      roleTags: ["reviewer", "fast"],
      enabled: true,
      circuitState: "HEALTHY",
    };

    const router = new KeyPoolRouter({
      keys: [key],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Checked resumed slice.",
                    comments: [
                      {
                        severity: "MAJOR",
                        category: "clarity",
                        summary: "Resumed sub-call comment",
                        bodyMarkdown: "Details.",
                      },
                    ],
                    scratchpadUpdates: {},
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 20 },
          }),
          { status: 200 },
        ),
    });

    const rubric = getRubricPack("academic-ml")!;
    const subExecutor = createRouterSubCallExecutor({
      router,
      doc,
      rubric,
      onNodeTrace: (t) => traces.push(t),
    });
    const planner = createRouterRlmPlanner({
      router,
      rubric,
      initialStepSeq: 2,
      onNodeTrace: (t) => traces.push(t),
    });
    void planner;

    let observedRootTokens = 0;
    let step = 0;
    const resumed = await runRlmLoop({
      runId: "rlm_no_collision",
      doc,
      topology: "MID",
      initialState: {
        runId: "rlm_no_collision",
        iteration: 2,
        depth: 0,
        maxDepth: 2,
        maxIterations: 6,
        maxSubCalls: 6,
        subCallsUsed: 2,
        visitedSpans: [],
        actionHistoryHashes: [],
        scratchpad: hugeScratchpad,
        emittedComments: [
          {
            commentId: "rlm_1_1",
            severity: "MINOR",
            category: "prior",
            summary: "Prior comment 1",
            bodyMarkdown: "Prior",
            anchorStatus: "UNANCHORED",
            sourceAgents: ["rlm:reviewer"],
            skepticVerdict: "SKIPPED",
          },
          {
            commentId: "rlm_2_1",
            severity: "MINOR",
            category: "prior",
            summary: "Prior comment 2",
            bodyMarkdown: "Prior",
            anchorStatus: "UNANCHORED",
            sourceAgents: ["rlm:reviewer"],
            skepticVerdict: "SKIPPED",
          },
        ],
        trace: [],
        completed: false,
      },
      decideNextAction: async (input) => {
        observedRootTokens = Math.max(observedRootTokens, input.rootPromptTokens);
        expect(input.rootPromptTokens).toBeLessThan(RLM_ROOT_PROMPT_MAX_TOKENS);
        if (step++ === 0) {
          return {
            action: {
              tool: "sub_call",
              role: "reviewer",
              instruction: "Review Section B",
              sliceRef: { startLine: 4, endLine: 6 },
              reasoningTier: "fast",
            },
          };
        }
        return {
          action: { tool: "finalize", summaryDraft: "Done without collision." },
        };
      },
      executeSubCall: subExecutor,
    });

    expect(observedRootTokens).toBeLessThan(RLM_ROOT_PROMPT_MAX_TOKENS);
    expect(resumed.state.completed).toBe(true);
    // Resumed sub_call must use seq=3 (not 1!), avoiding collision with rlm_1_1 and rlm_2_1
    expect(traces[0]?.nodeId).toBe("rlm_sub_3");
    const commentIds = resumed.emittedComments.map((c) => c.commentId);
    expect(commentIds).toContain("rlm_1_1");
    expect(commentIds).toContain("rlm_2_1");
    expect(commentIds).toContain("rlm_3_1");
    expect(new Set(commentIds).size).toBe(3);
  });
});
