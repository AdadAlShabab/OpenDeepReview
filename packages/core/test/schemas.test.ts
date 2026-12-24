import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AnchoredReviewCommentSchema,
  BudgetEstimateSchema,
  CitationReportSchema,
  DocumentLocationSchema,
  DomainProfileOrCustomSchema,
  DomainRubricPackSchema,
  MarkdownIRResultSchema,
  NormalizedBoundingBoxSchema,
  NormalizedDocumentSchema,
  PipelineCheckpointSchema,
  ProviderCatalogEntrySchema,
  ProviderIdSchema,
  ProviderKeyEntrySchema,
  RagEvidenceCardSchema,
  RagSnapshotSchema,
  ReviewResultSchema,
  RevisionTriageSchema,
  RlmActionSchema,
  RlmSessionStateSchema,
  ScoutFindingSchema,
  TableAuditFindingSchema,
  VersionDiffItemSchema,
} from "../src/schemas/index.js";
import {
  BUILT_IN_RUBRICS,
  getRubricPack,
  loadCustomRubric,
} from "../src/rubrics/index.js";

describe("Core Zod Schemas", () => {
  it("validates NormalizedBoundingBox bounds and refinements (left <= right, top <= bottom)", () => {
    expect(
      NormalizedBoundingBoxSchema.parse({
        left: 0.1,
        top: 0.2,
        right: 0.8,
        bottom: 0.9,
      }),
    ).toEqual({ left: 0.1, top: 0.2, right: 0.8, bottom: 0.9 });

    // Degenerate zero-area box is allowed
    expect(
      NormalizedBoundingBoxSchema.safeParse({
        left: 0.5,
        top: 0.5,
        right: 0.5,
        bottom: 0.5,
      }).success,
    ).toBe(true);

    // left > right fails
    expect(
      NormalizedBoundingBoxSchema.safeParse({
        left: 0.7,
        top: 0.2,
        right: 0.4,
        bottom: 0.6,
      }).success,
    ).toBe(false);

    // top > bottom fails
    expect(
      NormalizedBoundingBoxSchema.safeParse({
        left: 0.1,
        top: 0.8,
        right: 0.5,
        bottom: 0.3,
      }).success,
    ).toBe(false);

    // Out-of-[0,1] bounds fail
    expect(
      NormalizedBoundingBoxSchema.safeParse({
        left: -0.01,
        top: 0,
        right: 0.5,
        bottom: 0.5,
      }).success,
    ).toBe(false);
    expect(
      NormalizedBoundingBoxSchema.safeParse({
        left: 0,
        top: 0,
        right: 1.05,
        bottom: 0.5,
      }).success,
    ).toBe(false);
  });

  it("validates DocumentLocation discriminated union and caps PDF boxes at 50", () => {
    const validBox = { left: 0.1, top: 0.1, right: 0.9, bottom: 0.2 };
    const pdfLoc = DocumentLocationSchema.parse({
      kind: "pdf",
      pageNumber: 3,
      quoteSelector: { exact: "Theorem 1 holds", prefix: "Clearly, ", suffix: "." },
      boundingBoxes: Array.from({ length: 50 }, () => validBox),
    });
    expect(pdfLoc.kind).toBe("pdf");

    const tooManyBoxes = DocumentLocationSchema.safeParse({
      kind: "pdf",
      pageNumber: 3,
      quoteSelector: { exact: "Theorem 1 holds" },
      boundingBoxes: Array.from({ length: 51 }, () => validBox),
    });
    expect(tooManyBoxes.success).toBe(false);

    const textLoc = DocumentLocationSchema.parse({
      kind: "text",
      firstLine: 10,
      lastLine: 12,
      firstColumn: 1,
      lastColumn: 42,
      quotedLinePreview: "We assume bounded variance.",
    });
    expect(textLoc.kind).toBe("text");

    const slideLoc = DocumentLocationSchema.parse({
      kind: "slide",
      slideNumber: 4,
      elementIndex: 2,
      quoteSelector: { exact: "Q4 ARR grew 42% YoY" },
    });
    expect(slideLoc.kind).toBe("slide");
  });

  it("validates AnchoredReviewComment, CitationReport, ScoutFinding, RevisionTriage, and VersionDiffItem", () => {
    const citation = CitationReportSchema.parse({
      refNum: 1,
      rawReference: "[1] Doe et al., Test Paper, NeurIPS 2024.",
      citationKey: "doe2024test",
      entryType: "paper",
      finalVerdict: "OK",
      sourceUrls: ["https://openalex.org/W123456789"],
      firstAuthorFamilyNameMatch: true,
      fieldComparisons: [
        { field: "title", extracted: "Test Paper", retrieved: "Test Paper", matches: true },
      ],
      faithfulnessStatus: "SUPPORTED",
    });
    expect(citation.sourceUrls).toHaveLength(1);

    // Invalid URL rejected by Zod v4 z.url()
    expect(
      CitationReportSchema.safeParse({
        ...citation,
        sourceUrls: ["not-a-valid-url"],
      }).success,
    ).toBe(false);

    const comment = AnchoredReviewCommentSchema.parse({
      commentId: "c-1",
      severity: "MAJOR",
      category: "ml-ablations",
      summary: "Missing ablation for routing weight",
      bodyMarkdown: "The paper introduces a routing weight $\\alpha$ without ablating $\\alpha = 0$.",
      anchorStatus: "EXACT",
      location: {
        kind: "text",
        firstLine: 45,
        lastLine: 48,
        quotedLinePreview: "We set alpha = 0.5 across all experiments.",
      },
      citationReport: citation,
      sourceAgents: ["reviewer-ml-1"],
    });
    expect(comment.skepticVerdict).toBe("SKIPPED");

    const scout = ScoutFindingSchema.parse({
      findingId: "sf-1",
      kind: "MISSING_BASELINE",
      title: "Baseline X (2025)",
      summary: "Directly addresses the same sparse routing setting.",
      authors: ["A. Author"],
      year: 2025,
      url: "https://arxiv.org/abs/2501.00001",
      verifiedSource: "ARXIV",
      relevanceNote: "Should be compared in Table 2.",
      affectedSections: ["Experiments"],
    });
    expect(scout.verifiedSource).toBe("ARXIV");

    const triage = RevisionTriageSchema.parse({
      commentId: "c-1",
      reviewId: "rev-1",
      status: "AGREE",
      note: "Will add ablation in Table 3.",
      owner: "Alice",
      priorityOrder: 1,
      updatedAt: "2026-12-23T06:00:00Z",
    });
    expect(triage.status).toBe("AGREE");

    const diffItem = VersionDiffItemSchema.parse({
      diffId: "d-1",
      v1ReviewId: "rev-1",
      v2ReviewId: "rev-2",
      v1CommentId: "c-1",
      status: "RESOLVED",
      confidence: 0.94,
      evidenceQuote: "Table 3 now reports alpha in {0, 0.25, 0.5, 1.0}.",
      explanation: "The ablation requested in c-1 was added in Section 4.2.",
      sectionPath: "4.2 Ablation Studies",
    });
    expect(diffItem.status).toBe("RESOLVED");
  });

  it("enforces provider registry exclusions (no GitHub Models) and validates provider schemas", () => {
    expect(ProviderIdSchema.safeParse("github-models").success).toBe(false);
    expect(ProviderIdSchema.safeParse("google-ai-studio").success).toBe(true);
    expect(ProviderIdSchema.safeParse("ollama").success).toBe(true);

    const catalog = ProviderCatalogEntrySchema.parse({
      provider: "openrouter",
      displayName: "OpenRouter",
      adapter: "openai-compat",
      defaultBaseUrl: "https://openrouter.ai/api/v1",
      supportsBrowserCors: true,
      requiresProxyByDefault: false,
      defaultPrivacyTier: "ZERO_RETENTION",
      privacyNotice: "Depends on selected upstream model provider.",
      defaultModels: [
        {
          id: "openrouter/free",
          label: "OpenRouter Free Router",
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
    });
    expect(catalog.provider).toBe("openrouter");

    const keyEntry = ProviderKeyEntrySchema.parse({
      id: "key-1",
      provider: "google-ai-studio",
      label: "Free AI Studio",
      apiKey: "AIza-test-placeholder",
      model: "gemini-3.8-flash",
      capabilities: {
        jsonSchema: true,
        thinking: true,
        vision: true,
        maxContextTokens: 1000000,
        maxOutputTokens: 8192,
      },
      limits: { rpm: 15, tpm: 1000000, rpd: 1500 },
      priority: 1,
      privacyTier: "MAY_TRAIN",
      roleTags: ["segmenter", "reviewer", "synthesizer"],
      enabled: true,
      circuitState: "HEALTHY",
    });
    expect(keyEntry.circuitState).toBe("HEALTHY");

    const budget = BudgetEstimateSchema.parse({
      topology: "MID",
      contextMode: "RAG",
      estimatedCalls: 12,
      estimatedInputTokens: 80000,
      estimatedOutputTokens: 12000,
      lowCostUsd: 0,
      medianCostUsd: 0,
      highCostUsd: 0,
      estimatedWallClockSec: 180,
      fitsRemainingDailyQuota: true,
      warnings: [],
      requiresPrivacyConsent: true,
    });
    expect(budget.requiresPrivacyConsent).toBe(true);
  });

  it("validates Ingest, RAG, RLM, and Pipeline checkpoint/result schemas", () => {
    const mdIr = MarkdownIRResultSchema.parse({
      markdownIR: "---\ntitle: Test\n---\n# Intro\nHello",
      frontmatter: { title: "Test", pages: 4, verified: true },
      sourceSpanMap: [
        {
          mdStartLine: 4,
          mdEndLine: 5,
          location: {
            kind: "text",
            firstLine: 1,
            lastLine: 2,
            quotedLinePreview: "Hello",
          },
        },
      ],
      qualityScore: 0.95,
      headingsCount: 1,
      tablesCount: 0,
      citationsCount: 0,
      cleanedByLlm: false,
      fidelityCheck: {
        passed: true,
        score: 1,
        numericTokenMatch: 1,
        citationKeyMatch: 1,
        alnumTokenMatch: 1,
        mismatchedTokens: [],
        fallbackUsed: false,
      },
    });
    expect(mdIr.qualityScore).toBe(0.95);

    const tableAudit = TableAuditFindingSchema.parse({
      findingId: "ta-1",
      tableId: "tbl-1",
      kind: "ROW_SUM_MISMATCH",
      expectedValue: "120",
      actualValue: "110",
      delta: -10,
      summary: "Row 2 sum is 120 but Total reports 110.",
      mdLine: 42,
    });
    expect(tableAudit.delta).toBe(-10);

    const doc = NormalizedDocumentSchema.parse({
      docId: "doc-1",
      versionNumber: 1,
      sha256: "abc123",
      title: "Sample Doc",
      format: "markdown",
      fileName: "sample.md",
      byteSize: 1024,
      lineCount: 40,
      estimatedTokens: 250,
      rawText: "# Sample\nBody",
      markdownIR: "# Sample\nBody",
      sourceSpanMap: [],
      sections: [
        {
          sectionId: "sec-1",
          title: "Sample",
          level: 1,
          mdStartLine: 1,
          mdEndLine: 2,
          tokenEstimate: 10,
          densityScore: 0.2,
        },
      ],
      tables: [],
      rawReferences: [],
      bibtexEntries: [],
      definedTerms: [],
      labels: [],
      createdAt: "2026-12-23T06:00:00Z",
    });
    expect(doc.versionNumber).toBe(1);

    const ragSnapshot = RagSnapshotSchema.parse({
      version: 1,
      docSha256: "abc123",
      embeddingMode: "bm25-only",
      oramaSerializedJson: "{}",
      chunks: [
        {
          chunkId: "ch-1",
          isParent: true,
          docId: "doc-1",
          sectionPath: "1 Intro",
          mdStartLine: 1,
          mdEndLine: 20,
          blockType: "prose",
          text: "Intro text",
          tokenEstimate: 50,
          labels: ["sec:intro"],
          definedTerms: [],
          citations: [],
        },
      ],
      crossRefGraph: {
        definitions: { "sec:intro": "ch-1" },
        edges: { "ch-1": [] },
      },
      createdAt: "2026-12-23T06:00:00Z",
    });
    expect(ragSnapshot.version).toBe(1);

    const evidenceCard = RagEvidenceCardSchema.parse({
      chunkId: "ch-1",
      score: 0.91,
      expandedViaCrossRef: false,
      sectionPath: "1 Intro",
      blockType: "prose",
      excerpt: "Intro text",
      mdStartLine: 1,
      mdEndLine: 20,
    });
    expect(evidenceCard.score).toBe(0.91);

    // RLM actions & bounds
    const grepAction = RlmActionSchema.parse({
      tool: "grep_regex",
      pattern: "liability",
      maxHits: 20,
    });
    expect(grepAction.tool).toBe("grep_regex");
    expect(
      RlmActionSchema.safeParse({ tool: "grep_regex", pattern: "x", maxHits: 51 }).success,
    ).toBe(false);
    expect(
      RlmActionSchema.safeParse({
        tool: "map_sub_calls",
        maxConcurrency: 7,
        items: [
          {
            id: "1",
            role: "reviewer",
            instruction: "Check",
            sliceRef: { startLine: 1, endLine: 10 },
          },
        ],
      }).success,
    ).toBe(false);

    const rlmState = RlmSessionStateSchema.parse({
      runId: "run-1",
      iteration: 2,
      depth: 1,
      maxDepth: 2,
      maxIterations: 10,
      maxSubCalls: 15,
      subCallsUsed: 3,
      visitedSpans: [[1, 100]],
      actionHistoryHashes: ["hash-1"],
      scratchpad: { cap: "$1M" },
      emittedComments: [],
      trace: [
        {
          stepIndex: 0,
          depth: 0,
          action: grepAction,
          resultSummary: "Found 3 matches",
          tokensIn: 400,
          tokensOut: 60,
          latencyMs: 12,
        },
      ],
      completed: false,
    });
    expect(rlmState.maxDepth).toBe(2);

    const checkpoint = PipelineCheckpointSchema.parse({
      runId: "run-1",
      reviewId: "rev-1",
      docId: "doc-1",
      docSha256: "abc123",
      topology: "MID",
      contextMode: "AUTO",
      domainProfile: "corporate-legal",
      stage: "RLM_LOOP",
      completedNodeIds: ["intake", "segment"],
      segments: [
        {
          segmentId: "seg-1",
          title: "Definitions",
          mdStartLine: 1,
          mdEndLine: 50,
          computeTier: "HIGH",
          tokenEstimate: 1200,
        },
      ],
      segmentReviews: {},
      rlmState,
      citationReports: [],
      scoutFindings: [],
      skepticDropped: [],
      nodeTraces: [],
      failoverEvents: [],
      updatedAt: "2026-12-23T06:00:00Z",
    });
    expect(checkpoint.stage).toBe("RLM_LOOP");

    const reviewResult = ReviewResultSchema.parse({
      reviewId: "rev-1",
      docId: "doc-1",
      topology: "MID",
      domainProfile: "academic-ml",
      contextModeUsed: "RAG",
      status: "COMPLETED",
      reviewMarkdown: "# Review Summary\nConstructive feedback.",
      anchoredComments: [],
      citationReports: [],
      scoutFindings: [],
      tableAudits: [tableAudit],
      telemetry: {
        totalInputTokens: 1000,
        totalOutputTokens: 300,
        totalCostUsd: 0,
        totalDurationMs: 4200,
        callsCount: 3,
        skepticDroppedCount: 0,
        failoverEvents: [],
        nodeTraces: [],
      },
      createdAt: "2026-12-23T06:00:00Z",
    });
    expect(reviewResult.anchoredComments).toHaveLength(0);
    // Verify custom rubric IDs are accepted
    expect(DomainProfileOrCustomSchema.parse("my-custom-rubric")).toBe("my-custom-rubric");
  });

  it("produces valid JSON Schema via Zod v4 z.toJSONSchema() for structured LLM outputs", () => {
    const commentOutputSchema = z.object({
      comments: z.array(
        z.object({
          severity: z.enum(["CRITICAL", "MAJOR", "MINOR", "SUGGESTION"]),
          category: z.string(),
          summary: z.string(),
          bodyMarkdown: z.string(),
          suggestedEdit: z.string().optional(),
          pageHint: z.number().int().min(1).optional(),
          quoteHint: z
            .object({
              exact: z.string(),
              prefix: z.string().optional(),
              suffix: z.string().optional(),
            })
            .optional(),
        }),
      ),
    });

    const jsonSchema = z.toJSONSchema(commentOutputSchema);
    expect(jsonSchema).toHaveProperty("type", "object");
    expect(jsonSchema).toHaveProperty("properties.comments");

    // Also ensure schemas containing .refine() convert cleanly with unrepresentable: "any"
    const fullCommentJsonSchema = z.toJSONSchema(AnchoredReviewCommentSchema, {
      unrepresentable: "any",
    });
    expect(fullCommentJsonSchema).toHaveProperty("type", "object");
    expect(fullCommentJsonSchema).toHaveProperty("properties.commentId");
  });
});

describe("Built-in & Custom Domain Rubrics", () => {
  const EXPECTED_IDS = [
    "academic-ml",
    "academic-theory",
    "academic-empirical",
    "corporate-legal",
    "corporate-finance",
    "corporate-rfc",
    "corporate-deck",
  ] as const;

  it("loads and validates all 7 built-in domain rubric packs", () => {
    expect(BUILT_IN_RUBRICS).toHaveLength(7);
    for (const id of EXPECTED_IDS) {
      const pack = getRubricPack(id);
      expect(pack).toBeDefined();
      expect(DomainRubricPackSchema.parse(pack)).toEqual(pack);
      expect(pack?.criteria.length).toBeGreaterThanOrEqual(4);
    }
    expect(getRubricPack("nonexistent-rubric")).toBeUndefined();
  });

  it("supports custom rubric loading and validation", () => {
    const customJson = JSON.stringify({
      id: "custom-biotech-patent",
      family: "corporate",
      name: "Biotech Patent Claim Review",
      description: "Checks claim scope, enablement, and prior-art differentiation.",
      personaSystemPrompt: "You are a patent prosecution reviewer.",
      defaultScoutKind: "corporate",
      checklistModeSupported: true,
      criteria: [
        {
          id: "patent-enablement",
          title: "Enablement & Written Description",
          description: "Check whether broad genus claims are supported by working examples.",
          defaultSeverity: "CRITICAL",
          weight: 1.5,
          promptHints: ["Compare independent claim breadth against Example 1-3 scope."],
        },
      ],
    });

    const loaded = loadCustomRubric(customJson);
    expect(loaded.id).toBe("custom-biotech-patent");
    expect(getRubricPack("custom-biotech-patent", [loaded])).toEqual(loaded);

    expect(() =>
      loadCustomRubric({ id: "bad", family: "academic" }),
    ).toThrow();
  });
});
