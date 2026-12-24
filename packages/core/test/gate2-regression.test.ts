import { describe, expect, it } from "vitest";
import { extractCitations, verifyCitations } from "../src/citations/index.js";
import {
  auditTablesAndProse,
  ingestDocument,
} from "../src/ingest/index.js";
import {
  resumeFromCheckpoint,
  runReviewPipeline,
} from "../src/pipeline/index.js";
import { KeyPoolRouter, type FetchLike } from "../src/providers/index.js";
import {
  RlmSandboxEnvironment,
  runRlmLoop,
} from "../src/rlm/index.js";
import type {
  NormalizedDocument,
  PipelineCheckpoint,
  ProviderKeyEntry,
  RlmAction,
} from "../src/schemas/index.js";

function makeKey(id = "k_gate2"): ProviderKeyEntry {
  return {
    id,
    provider: "openrouter",
    label: "Gate2 Test Key",
    apiKey: "sk-gate2",
    model: "openrouter/free",
    capabilities: {
      jsonSchema: true,
      thinking: true,
      vision: false,
      maxContextTokens: 128_000,
      maxOutputTokens: 8_192,
    },
    limits: { rpm: 100, tpm: 1_000_000, rpd: 1_000 },
    priority: 1,
    privacyTier: "ZERO_RETENTION",
    roleTags: [
      "segmenter",
      "reviewer",
      "verifier",
      "synthesizer",
      "scout",
      "fast",
    ],
    enabled: true,
    circuitState: "HEALTHY",
  };
}

describe("Gate 2 Regression: RLM Sandbox Bounds & Cycle Guard", () => {
  it("enforces read_span 4,000-token cap even under 400 lines and truncates single oversized lines", async () => {
    // 100 lines x ~280 chars (~70 tokens each) -> ~7,000 tokens total (< 400 lines)
    const denseLines = Array.from(
      { length: 100 },
      (_, i) =>
        `Line ${i + 1}: ` +
        "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi ".repeat(
          3,
        ),
    ).join("\n");

    const doc = await ingestDocument({
      data: `# Dense Doc\n${denseLines}`,
      fileName: "dense-tokens.md",
    });

    const env = new RlmSandboxEnvironment({ doc });
    const res = await env.executeLocalTool({
      tool: "read_span",
      startLine: 1,
      endLine: 100,
    });
    expect(res.ok).toBe(true);
    const data = res.data as {
      startLine: number;
      endLine: number;
      truncated: boolean;
      nextStartLine?: number;
      tokenEstimate: number;
    };
    expect(data.endLine).toBeLessThan(100);
    expect(data.tokenEstimate).toBeLessThanOrEqual(4000);
    expect(data.truncated).toBe(true);
    expect(data.nextStartLine).toBe(data.endLine + 1);

    // Single line > 4,000 tokens (> 16,000 chars)
    const hugeSingleLineDoc = await ingestDocument({
      data: "x".repeat(24_000),
      fileName: "single-huge-line.md",
    });
    const env2 = new RlmSandboxEnvironment({ doc: hugeSingleLineDoc });
    const hugeLines = hugeSingleLineDoc.markdownIR.split(/\r?\n/);
    const hugeLineNumber = hugeLines.findIndex((l) => l.length > 20_000) + 1;
    expect(hugeLineNumber).toBeGreaterThan(0);
    const hugeRes = await env2.executeLocalTool({
      tool: "read_span",
      startLine: hugeLineNumber,
      endLine: hugeLineNumber,
    });
    expect(hugeRes.ok).toBe(true);
    const hugeData = hugeRes.data as {
      truncated: boolean;
      tokenEstimate: number;
      content: string;
    };
    expect(hugeData.truncated).toBe(true);
    expect(hugeData.tokenEstimate).toBe(4000);
    expect(hugeData.content).toContain("[truncated]");
  });

  it("blocks sub_call and map_sub_calls when depth reaches maxDepth <= 3 and guards canonicalized duplicate calls", async () => {
    const doc = await ingestDocument({
      data: "# S1\nLine A\n# S2\nLine B\n",
      fileName: "depth-guard.md",
    });

    let plannerStep = 0;
    const actions: RlmAction[] = [
      {
        tool: "sub_call",
        role: "reviewer",
        instruction: "Check S1",
        sliceRef: { startLine: 1, endLine: 2 },
        reasoningTier: "fast",
      },
      {
        tool: "map_sub_calls",
        maxConcurrency: 2,
        items: [
          {
            id: "i1",
            role: "reviewer",
            instruction: "Check S2",
            sliceRef: { startLine: 3, endLine: 4 },
            reasoningTier: "fast",
          },
        ],
      },
      { tool: "read_span", startLine: 1, endLine: 3 },
      { tool: "read_span", startLine: 1, endLine: 3 },
      { tool: "finalize", summaryDraft: "Depth and cycle guards verified." },
    ];

    const res = await runRlmLoop({
      runId: "rlm_depth_at_cap",
      doc,
      topology: "LOW",
      initialState: {
        runId: "rlm_depth_at_cap",
        iteration: 0,
        depth: 3,
        maxDepth: 3,
        maxIterations: 6,
        maxSubCalls: 4,
        subCallsUsed: 0,
        visitedSpans: [],
        actionHistoryHashes: [],
        scratchpad: {},
        emittedComments: [],
        trace: [],
        completed: false,
      },
      decideNextAction: async () => ({
        action: actions[plannerStep++] ?? {
          tool: "finalize",
          summaryDraft: "Done",
        },
      }),
      executeSubCall: async () => {
        throw new Error("Should not execute sub_call at maxDepth=3");
      },
    });

    expect(res.state.trace[0].blockedReason).toBe("MAX_DEPTH_EXCEEDED");
    expect(res.state.trace[1].blockedReason).toBe("MAX_DEPTH_EXCEEDED");
    expect(res.state.trace[3].blockedReason).toBe("CYCLE_GUARD_DUPLICATE_ACTION");
    expect(res.state.subCallsUsed).toBe(0);
    expect(res.state.completed).toBe(true);
  });
});

describe("Gate 2 Regression: Mid-Pipeline PAUSED_QUOTA Checkpoint Resume", () => {
  it("resumes RLM_LOOP from PAUSED_QUOTA checkpoint without re-running completed RLM iterations", async () => {
    const doc = await ingestDocument({
      data: "# Policy\nClause 1: Cap is $100.\nClause 2: Cap is $50.\n",
      fileName: "rlm-pause.md",
    });

    let plannerCalls = 0;
    let subCallAttempts = 0;
    let allowSubCalls = false;

    const router = new KeyPoolRouter({
      keys: [makeKey("k_rlm_pause")],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "# Synthesized RLM Report\n\nResumed cleanly.",
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        ),
    });

    // Fail with 429 on sub_call during iteration 1 -> router throws AllKeysExhaustedError if simulated via router,
    // so simulate AllKeysExhaustedError from router on iteration 1 sub_call.
    const checkpoints: PipelineCheckpoint[] = [];
    const paused = await runReviewPipeline({
      doc,
      router,
      topology: "LOW",
      domainProfile: "corporate-legal",
      requestedContextMode: "RLM",
      onCheckpoint: (cp) => {
        checkpoints.push(cp);
      },
      rlmPlanner: async (input) => {
        plannerCalls += 1;
        if (input.iteration === 0) {
          return { action: { tool: "list_sections", maxDepth: 2 } };
        }
        if (input.iteration === 1) {
          return {
            action: {
              tool: "sub_call",
              role: "verifier",
              instruction: "Verify clause cap",
              sliceRef: { startLine: 1, endLine: 3 },
              reasoningTier: "fast",
            },
          };
        }
        return {
          action: { tool: "finalize", summaryDraft: "Finished RLM after resume." },
        };
      },
      rlmSubCallExecutor: async () => {
        subCallAttempts += 1;
        if (!allowSubCalls) {
          const exhaustedRouter = new KeyPoolRouter({
            keys: [makeKey("k_exhaust")],
            fetchImpl: async () =>
              new Response("Too Many Requests", {
                status: 429,
                headers: { "Retry-After": "10" },
              }),
          });
          await exhaustedRouter.generateText({ role: "fast", prompt: "trigger 429" });
        }
        return {
          summary: "Verified clause cap.",
          comments: [
            {
              commentId: "rlm_c1",
              severity: "CRITICAL",
              category: "contradiction",
              summary: "Conflicting cap",
              bodyMarkdown: "$100 vs $50",
              anchorStatus: "UNANCHORED",
              sourceAgents: ["rlm:verifier"],
              skepticVerdict: "SKIPPED",
            },
          ],
          tokensIn: 30,
          tokensOut: 20,
          latencyMs: 5,
        };
      },
    });

    expect(paused.status).toBe("PAUSED");
    const lastCp = checkpoints[checkpoints.length - 1];
    expect(lastCp.stage).toBe("PAUSED_QUOTA");
    expect(lastCp.rlmState?.iteration).toBe(1);
    expect(lastCp.completedNodeIds).not.toContain("rlm_loop");
    expect(plannerCalls).toBe(2); // iter 0 + iter 1

    allowSubCalls = true;
    const resumedIterations: number[] = [];
    const resumed = await resumeFromCheckpoint({
      checkpoint: lastCp,
      doc,
      router,
      rlmPlanner: async (input) => {
        resumedIterations.push(input.iteration);
        if (input.iteration === 1) {
          return {
            action: {
              tool: "sub_call",
              role: "verifier",
              instruction: "Verify clause cap",
              sliceRef: { startLine: 1, endLine: 3 },
              reasoningTier: "fast",
            },
          };
        }
        return {
          action: { tool: "finalize", summaryDraft: "Finished RLM after resume." },
        };
      },
      rlmSubCallExecutor: async () => {
        subCallAttempts += 1;
        return {
          summary: "Verified clause cap.",
          comments: [
            {
              commentId: "rlm_c1",
              severity: "CRITICAL",
              category: "contradiction",
              summary: "Conflicting cap",
              bodyMarkdown: "$100 vs $50",
              anchorStatus: "UNANCHORED",
              sourceAgents: ["rlm:verifier"],
              skepticVerdict: "SKIPPED",
            },
          ],
          tokensIn: 30,
          tokensOut: 20,
          latencyMs: 5,
        };
      },
    });

    expect(resumed.status).toBe("COMPLETED");
    expect(resumedIterations).toEqual([1, 2]);
    expect(resumed.anchoredComments.some((c) => c.summary === "Conflicting cap")).toBe(
      true,
    );
    expect(subCallAttempts).toBe(2);
  });

  it("preserves Skeptic adjustments on citation comments across PAUSED_QUOTA mid-SKEPTIC resume", async () => {
    const docMd = [
      "# Paper With Suspect Citations",
      "",
      "See [1] and [2] for details.",
      "",
      "## References",
      '[1] J. Doe. "Real Paper Title One." In ICML, 2020.',
      '[2] A. Roe. "Real Paper Title Two." In NeurIPS, 2021.',
    ].join("\n");

    const doc = await ingestDocument({ data: docMd, fileName: "cit-skeptic.md" });

    let skepticCalls = 0;
    let shouldFailSecondSkeptic = true;

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("openalex.org/works?search=")) {
        if (url.includes("One")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: "https://openalex.org/W10",
                  title: "Real Paper Title One",
                  publication_year: 2020,
                  authorships: [{ author: { display_name: "K. He" } }], // wrong first author -> MAJOR_MISMATCH
                  primary_location: { source: { display_name: "ICML" } },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W11",
                title: "Real Paper Title Two",
                publication_year: 2021,
                authorships: [{ author: { display_name: "Y. LeCun" } }], // wrong first author -> MAJOR_MISMATCH
                primary_location: { source: { display_name: "NeurIPS" } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("export.arxiv.org")) {
        return new Response("<feed></feed>", { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = body.messages?.find((m) => m.role === "system")?.content ?? "";
      const usr = body.messages?.find((m) => m.role === "user")?.content ?? "";

      if (sys.includes("Adversarial Skeptic")) {
        skepticCalls += 1;
        if (usr.includes("cit_1")) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      verdict: "DOWNGRADED",
                      reason: "Author initial ambiguity in metadata.",
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
            { status: 200 },
          );
        }
        if (shouldFailSecondSkeptic) {
          return new Response("Rate limit", {
            status: 429,
            headers: { "Retry-After": "10" },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: "CONFIRMED",
                    reason: "Confirmed.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        );
      }

      if (sys.includes("Synthesize a clear")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "# Summary\n\nDone." } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        );
      }

      if (usr.includes("Active Segment:")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ comments: [] }) } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ findings: [] }) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
        { status: 200 },
      );
    };

    const checkpoints: PipelineCheckpoint[] = [];
    const router1 = new KeyPoolRouter({ keys: [makeKey("k_s1")], fetchImpl });

    const paused = await runReviewPipeline({
      doc,
      router: router1,
      topology: "HIGH",
      domainProfile: "academic-ml",
      requestedContextMode: "GLOBAL",
      fetchImpl,
      onCheckpoint: (cp) => {
        checkpoints.push(cp);
      },
    });

    expect(paused.status).toBe("PAUSED");
    const lastCp = checkpoints[checkpoints.length - 1];
    expect(lastCp.completedNodeIds).toContain("skeptic:cit_1");

    shouldFailSecondSkeptic = false;
    const router2 = new KeyPoolRouter({ keys: [makeKey("k_s2")], fetchImpl });
    const resumed = await resumeFromCheckpoint({
      checkpoint: lastCp,
      doc,
      router: router2,
      fetchImpl,
    });

    expect(resumed.status).toBe("COMPLETED");
    const citComment = resumed.anchoredComments.find(
      (c) => c.commentId === "cit_1",
    );
    expect(citComment).toBeDefined();
    // Bug check: cit_1 was DOWNGRADED (MAJOR -> MINOR) before PAUSED_QUOTA!
    expect(citComment?.skepticVerdict).toBe("DOWNGRADED");
    expect(citComment?.severity).toBe("MINOR");
    expect(skepticCalls).toBe(3); // 1 for cit_1 (before pause) + 1 failed + 1 resumed
  });
});

describe("Gate 2 Regression: Citations & Corporate Math Edge Cases", () => {
  it("verifies plain-text References for year-off-by-1 (MINOR_MISMATCH), same title + wrong first author (MAJOR_MISMATCH), and non-paper URLs (SKIPPED)", async () => {
    const md = [
      "# Related Work",
      "",
      "See [1], [2], [3], and [4].",
      "",
      "## References",
      '[1] J. Kaplan, S. McCandlish. "Scaling Laws for Neural Language Models." arXiv preprint, 2021.',
      '[2] Jane Doe, John Smith. "Deep Residual Learning for Image Recognition." ICML, 2016.',
      "[3] HuggingFace Transformers Library. https://huggingface.co/docs/transformers",
      "[4] https://docs.python.org/3/library/asyncio.html",
    ].join("\n");

    const doc = await ingestDocument({ data: md, fileName: "plain-refs.md" });
    const extracted = await extractCitations(doc);
    expect(extracted).toHaveLength(4);
    expect(extracted[2].entryType).toBe("non_paper");
    expect(extracted[3].entryType).toBe("non_paper");

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("openalex.org/works?search=") && url.includes("Scaling")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W1",
                title: "Scaling Laws for Neural Language Models",
                publication_year: 2020, // off-by-1 from 2021
                authorships: [{ author: { display_name: "Jared Kaplan" } }],
                primary_location: { source: { display_name: "arXiv" } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("openalex.org/works?search=") && url.includes("Residual")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: "https://openalex.org/W2",
                title: "Deep Residual Learning for Image Recognition",
                publication_year: 2016,
                authorships: [{ author: { display_name: "Kaiming He" } }], // wrong first author
                primary_location: { source: { display_name: "ICML" } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
    };

    const reports = await verifyCitations(extracted, {
      fetchImpl: mockFetch,
      sleepMs: async () => {},
    });

    expect(reports).toHaveLength(4);
    expect(reports[0].finalVerdict).toBe("MINOR_MISMATCH");
    expect(reports[1].finalVerdict).toBe("MAJOR_MISMATCH");
    expect(reports[1].firstAuthorFamilyNameMatch).toBe(false);
    expect(reports[2].finalVerdict).toBe("SKIPPED");
    expect(reports[3].finalVerdict).toBe("SKIPPED");
  });

  it("flags prose-vs-table scale unit mismatch ($150K in prose vs $150M in table) and YoY drift with Total column", async () => {
    const md = [
      "# Corporate Revenue Audit",
      "",
      "| Segment | 2024 | 2025 | Total | YoY % |",
      "| --- | --- | --- | --- | --- |",
      "| Cloud | $100M | $150M | $250M | 35.0% |", // YoY should be 50.0%
      "",
      "Cloud generated $150K in 2025.", // 1,000x scale mismatch vs $150M!
    ].join("\n");

    const doc = await ingestDocument({ data: md, fileName: "unit-drift.md" });
    const findings = auditTablesAndProse(doc);
    const kinds = findings.map((f) => f.kind);

    expect(kinds).toContain("YOY_DRIFT");
    expect(kinds).toContain("PROSE_TABLE_MISMATCH");
  });
});
