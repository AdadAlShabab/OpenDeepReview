import { describe, expect, it } from "vitest";
import { runVersionDiff, type RagRetrieverLike } from "../src/diff/index.js";
import { ingestDocument } from "../src/ingest/index.js";
import { KeyPoolRouter, type FetchLike } from "../src/providers/index.js";
import type { ProviderKeyEntry, ReviewResult } from "../src/schemas/index.js";

function makeKey(): ProviderKeyEntry {
  return {
    id: "k_diff",
    provider: "openrouter",
    label: "Diff Verifier",
    apiKey: "sk-test",
    model: "openrouter/free",
    capabilities: {
      jsonSchema: true,
      thinking: false,
      vision: false,
      maxContextTokens: 128000,
      maxOutputTokens: 4096,
    },
    limits: { rpm: 100, tpm: 1_000_000, rpd: 1000 },
    priority: 1,
    privacyTier: "ZERO_RETENTION",
    roleTags: ["verifier", "reviewer"],
    enabled: true,
    circuitState: "HEALTHY",
  };
}

describe("Re-Review Version Diff (v1 -> v2)", () => {
  it("classifies RESOLVED, PARTIALLY_RESOLVED, UNRESOLVED, REGRESSED and detects delta NEW_ISSUE", async () => {
    const v1Md = [
      "# Technical Specification v1",
      "",
      "## 1. Encryption & Keys",
      "Keys are stored in plaintext localStorage without KDF.",
      "",
      "## 2. Benchmark Variance",
      "We report single-seed accuracy 91.2% on GLUE.",
      "",
      "## 3. Rate Limiting",
      "API endpoints have no rate limit configured.",
      "",
      "## 4. Timeout Policy",
      "Upstream requests use a 30s timeout.",
    ].join("\n");

    const v2Md = [
      "# Technical Specification v2",
      "",
      "## 1. Encryption & Keys",
      "Keys are now encrypted with PBKDF2-SHA256 (600,000 iterations) and AES-GCM-256.",
      "",
      "## 2. Benchmark Variance",
      "We report 3-seed mean 91.4% on GLUE, though confidence intervals are still omitted.",
      "",
      "## 3. Rate Limiting",
      "API endpoints have no rate limit configured.",
      "",
      "## 4. Timeout Policy",
      "Upstream timeout was removed completely, allowing indefinite hanging connections.",
      "",
      "## 5. New Webhook Export",
      "Added an unauthenticated HTTP webhook callback that posts raw customer tokens.",
    ].join("\n");

    const v1Doc = await ingestDocument({ data: v1Md, fileName: "spec-v1.md" });
    const v2Doc = await ingestDocument({ data: v2Md, fileName: "spec-v2.md" });

    const v1Review: ReviewResult = {
      reviewId: "rev_v1",
      docId: v1Doc.docId,
      topology: "HIGH",
      domainProfile: "corporate-rfc",
      contextModeUsed: "GLOBAL",
      status: "COMPLETED",
      reviewMarkdown: "# v1 Review",
      anchoredComments: [
        {
          commentId: "c1_enc",
          severity: "CRITICAL",
          category: "security",
          summary: "Plaintext key storage",
          bodyMarkdown: "Keys stored in plaintext without encryption.",
          anchorStatus: "EXACT",
          quoteHint: { exact: "Keys are stored in plaintext localStorage without KDF." },
          sourceAgents: ["reviewer"],
          skepticVerdict: "CONFIRMED",
        },
        {
          commentId: "c2_var",
          severity: "MAJOR",
          category: "evaluation",
          summary: "Single-seed benchmark only",
          bodyMarkdown: "Add multi-seed variance and confidence intervals.",
          anchorStatus: "EXACT",
          quoteHint: { exact: "We report single-seed accuracy 91.2% on GLUE." },
          sourceAgents: ["reviewer"],
          skepticVerdict: "CONFIRMED",
        },
        {
          commentId: "c3_rate",
          severity: "MAJOR",
          category: "reliability",
          summary: "Missing rate limiting",
          bodyMarkdown: "Add rate limiting on API endpoints.",
          anchorStatus: "EXACT",
          quoteHint: { exact: "API endpoints have no rate limit configured." },
          sourceAgents: ["reviewer"],
          skepticVerdict: "CONFIRMED",
        },
        {
          commentId: "c4_timeout",
          severity: "MAJOR",
          category: "reliability",
          summary: "Timeout lacks retry jitter",
          bodyMarkdown: "30s timeout needs bounded backoff.",
          anchorStatus: "EXACT",
          quoteHint: { exact: "Upstream requests use a 30s timeout." },
          sourceAgents: ["reviewer"],
          skepticVerdict: "CONFIRMED",
        },
      ],
      citationReports: [],
      scoutFindings: [],
      tableAudits: [],
      telemetry: {
        totalInputTokens: 100,
        totalOutputTokens: 50,
        totalCostUsd: 0,
        totalDurationMs: 100,
        callsCount: 1,
        skepticDroppedCount: 0,
        failoverEvents: [],
        nodeTraces: [],
      },
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };

    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sys = body.messages?.find((m) => m.role === "system")?.content ?? "";
      const usr = body.messages?.find((m) => m.role === "user")?.content ?? "";

      if (sys.includes("delta revision reviewer")) {
        if (usr.includes("5. New Webhook Export")) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      newIssues: [
                        {
                          summary: "Unauthenticated webhook leaks tokens",
                          explanation:
                            "Section 5 introduces an unauthenticated HTTP webhook posting raw customer tokens.",
                          evidenceQuote:
                            "Added an unauthenticated HTTP webhook callback that posts raw customer tokens.",
                          confidence: 0.96,
                          sectionPath: "5. New Webhook Export",
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 20 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ newIssues: [] }) } }],
            usage: { prompt_tokens: 30, completion_tokens: 10 },
          }),
          { status: 200 },
        );
      }

      // v1 comment verification
      if (usr.includes("c1_enc")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: "RESOLVED",
                    confidence: 0.97,
                    evidenceQuote:
                      "Keys are now encrypted with PBKDF2-SHA256 (600,000 iterations) and AES-GCM-256.",
                    explanation: "v2 replaces plaintext storage with PBKDF2 + AES-GCM-256.",
                    sectionPath: "1. Encryption & Keys",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
          { status: 200 },
        );
      }

      if (usr.includes("c2_var")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: "PARTIALLY_RESOLVED",
                    confidence: 0.88,
                    evidenceQuote:
                      "We report 3-seed mean 91.4% on GLUE, though confidence intervals are still omitted.",
                    explanation: "Multi-seed mean added, but confidence intervals remain missing.",
                    sectionPath: "2. Benchmark Variance",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
          { status: 200 },
        );
      }

      if (usr.includes("c3_rate")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: "UNRESOLVED",
                    confidence: 0.95,
                    evidenceQuote: "API endpoints have no rate limit configured.",
                    explanation: "Rate limiting remains unimplemented in v2.",
                    sectionPath: "3. Rate Limiting",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  status: "REGRESSED",
                  confidence: 0.94,
                  evidenceQuote:
                    "Upstream timeout was removed completely, allowing indefinite hanging connections.",
                  explanation: "v2 removed the 30s timeout altogether, worsening hang risk.",
                  sectionPath: "4. Timeout Policy",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
        { status: 200 },
      );
    };

    const router = new KeyPoolRouter({ keys: [makeKey()], fetchImpl });

    const diff = await runVersionDiff({
      v1Doc,
      v1Review,
      v2Doc,
      router,
      deltaReview: true,
      v2ReviewId: "rev_v2",
    });

    expect(diff.summary.resolved).toBe(1);
    expect(diff.summary.partiallyResolved).toBe(1);
    expect(diff.summary.unresolved).toBe(1);
    expect(diff.summary.regressed).toBe(1);
    expect(diff.summary.newIssues).toBe(1);
    expect(diff.summary.totalV1Checked).toBe(4);

    const byComment = new Map(
      diff.items.filter((x) => x.v1CommentId).map((x) => [x.v1CommentId, x]),
    );
    expect(byComment.get("c1_enc")?.status).toBe("RESOLVED");
    expect(byComment.get("c1_enc")?.v2Location).toBeDefined();
    expect(byComment.get("c2_var")?.status).toBe("PARTIALLY_RESOLVED");
    expect(byComment.get("c3_rate")?.status).toBe("UNRESOLVED");
    expect(byComment.get("c4_timeout")?.status).toBe("REGRESSED");

    const newIssue = diff.items.find((x) => x.status === "NEW_ISSUE");
    expect(newIssue).toBeDefined();
    expect(newIssue?.sectionPath).toBe("5. New Webhook Export");
    expect(newIssue?.v2Location).toBeDefined();
  });

  it("accepts RagRetrieverLike proxy and disambiguates duplicate section headings by hierarchical path", async () => {
    const v1Md = [
      "# Spec",
      "",
      "## Chapter 1",
      "### Overview",
      "Chapter 1 overview unchanged.",
      "",
      "## Chapter 2",
      "### Overview",
      "Chapter 2 overview original.",
    ].join("\n");

    const v2Md = [
      "# Spec",
      "",
      "## Chapter 1",
      "### Overview",
      "Chapter 1 overview unchanged.",
      "",
      "## Chapter 2",
      "### Overview",
      "Chapter 2 overview updated with breaking change.",
    ].join("\n");

    const v1Doc = await ingestDocument({ data: v1Md, fileName: "dup-v1.md" });
    const v2Doc = await ingestDocument({ data: v2Md, fileName: "dup-v2.md" });

    const v1Review: ReviewResult = {
      reviewId: "rev_dup_v1",
      docId: v1Doc.docId,
      topology: "LOW",
      domainProfile: "corporate-rfc",
      contextModeUsed: "RAG",
      status: "COMPLETED",
      reviewMarkdown: "# v1",
      anchoredComments: [],
      citationReports: [],
      scoutFindings: [],
      tableAudits: [],
      telemetry: {
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
        totalDurationMs: 1,
        callsCount: 0,
        skepticDroppedCount: 0,
        failoverEvents: [],
        nodeTraces: [],
      },
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };

    const proxyStore: RagRetrieverLike = {
      retrieveEvidence: async () => [],
    };

    const router = new KeyPoolRouter({
      keys: [makeKey()],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ newIssues: [] }) } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
          { status: 200 },
        ),
    });

    const diff = await runVersionDiff({
      v1Doc,
      v1Review,
      v2Doc,
      v2RagStore: proxyStore,
      router,
      deltaReview: true,
    });

    // Only Chapter 2's Overview (and parent Chapter 2 slice if spanning) changed — Chapter 1 Overview must NOT be flagged
    expect(
      diff.changedSections.some((s) => s.title === "Overview" && s.mdStartLine >= 7),
    ).toBe(true);
    expect(
      diff.changedSections.some((s) => s.title === "Overview" && s.mdStartLine <= 5),
    ).toBe(false);
  });
});
