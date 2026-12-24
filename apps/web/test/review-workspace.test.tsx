import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  NormalizedDocument,
  PipelineCheckpoint,
  ReviewResult,
} from "@opendeepreview/core/schemas";
import { App } from "../src/App.js";
import { db } from "../src/db/index.js";
import { bindInMemoryTablesToRealDb } from "./in-memory-db.js";

function seedReviewFixtures(): {
  doc: NormalizedDocument;
  review: ReviewResult;
  checkpoint: PipelineCheckpoint;
} {
  const doc: NormalizedDocument = {
    docId: "doc_ws_1",
    versionNumber: 1,
    sha256: "sha_ws_1",
    title: "Gradient Convergence Analysis",
    format: "pdf",
    fileName: "convergence.pdf",
    byteSize: 1024,
    pageCount: 2,
    lineCount: 12,
    estimatedTokens: 120,
    rawText: "Theorem 1 convergence rate. Page 2 ablation table.",
    markdownIR: [
      "---",
      'title: "Gradient Convergence Analysis"',
      "---",
      "",
      "<!-- page:1 -->",
      "# 1. Theory",
      "Theorem 1 claims O(1/T) convergence.",
      "",
      "<!-- page:2 -->",
      "# 2. Ablations",
      "Table 1 shows 94.2% accuracy.",
    ].join("\n"),
    sourceSpanMap: [
      {
        mdStartLine: 6,
        mdEndLine: 7,
        sectionPath: "1. Theory",
        location: {
          kind: "pdf",
          pageNumber: 1,
          quoteSelector: { exact: "Theorem 1 claims O(1/T) convergence." },
          boundingBoxes: [{ left: 0.1, top: 0.2, right: 0.7, bottom: 0.24 }],
        },
      },
      {
        mdStartLine: 10,
        mdEndLine: 11,
        sectionPath: "2. Ablations",
        location: {
          kind: "pdf",
          pageNumber: 2,
          quoteSelector: { exact: "Table 1 shows 94.2% accuracy." },
          boundingBoxes: [{ left: 0.15, top: 0.35, right: 0.65, bottom: 0.4 }],
        },
      },
    ],
    sections: [
      {
        sectionId: "s1",
        title: "1. Theory",
        level: 1,
        mdStartLine: 6,
        mdEndLine: 7,
        tokenEstimate: 30,
        densityScore: 0.3,
      },
      {
        sectionId: "s2",
        title: "2. Ablations",
        level: 1,
        mdStartLine: 10,
        mdEndLine: 11,
        tokenEstimate: 30,
        densityScore: 0.2,
      },
    ],
    tables: [],
    rawReferences: ["[1] Vaswani et al. Attention Is All You Need. 2017."],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    pageTexts: [
      {
        pageNumber: 1,
        text: "Theorem 1 claims O(1/T) convergence.",
        items: [
          {
            str: "Theorem 1 claims O(1/T) convergence.",
            bbox: { left: 0.1, top: 0.2, right: 0.7, bottom: 0.24 },
          },
        ],
      },
      {
        pageNumber: 2,
        text: "Table 1 shows 94.2% accuracy.",
        items: [
          {
            str: "Table 1 shows 94.2% accuracy.",
            bbox: { left: 0.15, top: 0.35, right: 0.65, bottom: 0.4 },
          },
        ],
      },
    ],
    createdAt: "2026-12-23T00:00:00.000Z",
  };

  const review: ReviewResult = {
    reviewId: "rev_ws_1",
    docId: doc.docId,
    topology: "HIGH",
    domainProfile: "academic-ml",
    contextModeUsed: "RLM",
    status: "COMPLETED",
    reviewMarkdown: "# Summary\nConvergence bound holds when $L > 0$.",
    anchoredComments: [
      {
        commentId: "c_p1",
        severity: "CRITICAL",
        category: "proof",
        summary: "Missing smoothness constant in Theorem 1",
        bodyMarkdown: "Specify $L$-smoothness explicitly.",
        suggestedEdit: "Assume f is L-smooth.",
        anchorStatus: "EXACT",
        location: {
          kind: "pdf",
          pageNumber: 1,
          quoteSelector: { exact: "Theorem 1 claims O(1/T) convergence." },
          boundingBoxes: [{ left: 0.1, top: 0.2, right: 0.7, bottom: 0.24 }],
        },
        sourceAgents: ["reviewer:seg_1"],
        skepticVerdict: "CONFIRMED",
      },
      {
        commentId: "c_p2",
        severity: "MAJOR",
        category: "experiments",
        summary: "Ablation missing variance across seeds",
        bodyMarkdown: "Report standard deviation over 5 seeds.",
        anchorStatus: "EXACT",
        location: {
          kind: "pdf",
          pageNumber: 2,
          quoteSelector: { exact: "Table 1 shows 94.2% accuracy." },
          boundingBoxes: [{ left: 0.15, top: 0.35, right: 0.65, bottom: 0.4 }],
        },
        sourceAgents: ["reviewer:seg_2"],
        skepticVerdict: "CONFIRMED",
      },
      {
        commentId: "c_global",
        severity: "MINOR",
        category: "reproducibility",
        summary: "Provide hyperparameter seed table",
        bodyMarkdown: "Include full seed list in supplement.",
        anchorStatus: "UNANCHORED",
        sourceAgents: ["reviewer:seg_2"],
        skepticVerdict: "SKIPPED",
      },
    ],
    citationReports: [
      {
        refNum: 1,
        rawReference: "[1] Vaswani et al. Attention Is All You Need. 2017.",
        entryType: "paper",
        finalVerdict: "OK",
        retrievedBibtex: "@inproceedings{vaswani2017attention, title={Attention Is All You Need}}",
        sourceUrls: ["https://arxiv.org/abs/1706.03762"],
        firstAuthorFamilyNameMatch: true,
        fieldComparisons: [{ field: "year", extracted: "2017", retrieved: "2017", matches: true }],
      },
    ],
    scoutFindings: [
      {
        findingId: "sf_1",
        kind: "MISSING_BASELINE",
        title: "AdamW Decoupled Weight Decay",
        summary: "Key baseline for convergence comparison.",
        verifiedSource: "ARXIV",
        arxivId: "1711.05101",
        relevanceNote: "Directly compares O(1/T) schedules.",
        affectedSections: ["2. Ablations"],
      },
    ],
    tableAudits: [
      {
        findingId: "ta_1",
        tableId: "table_1",
        kind: "ROW_SUM_MISMATCH",
        expectedValue: "100",
        actualValue: "98",
        delta: -2,
        summary: "Row sum mismatch in Table 1",
        mdLine: 11,
      },
    ],
    telemetry: {
      totalInputTokens: 500,
      totalOutputTokens: 200,
      totalCostUsd: 0,
      totalDurationMs: 1200,
      callsCount: 4,
      skepticDroppedCount: 1,
      failoverEvents: [],
      nodeTraces: [
        {
          nodeId: "rlm_root_1",
          stage: "RLM_LOOP",
          provider: "openrouter",
          model: "openrouter/free",
          keyId: "key_1",
          tokensIn: 250,
          tokensOut: 100,
          latencyMs: 600,
          status: "OK",
          startedAt: "2026-12-23T00:00:00.000Z",
        },
      ],
    },
    createdAt: "2026-12-23T00:00:00.000Z",
    completedAt: "2026-12-23T00:00:01.000Z",
  };

  const checkpoint: PipelineCheckpoint = {
    runId: "run_ws_1",
    reviewId: review.reviewId,
    docId: doc.docId,
    docSha256: doc.sha256,
    topology: "HIGH",
    contextMode: "RLM",
    domainProfile: "academic-ml",
    stage: "COMPLETED",
    completedNodeIds: ["intake", "segmentation", "rlm_loop", "synthesis"],
    segments: [],
    segmentReviews: {},
    rlmState: {
      runId: "run_ws_1",
      iteration: 1,
      depth: 0,
      maxDepth: 2,
      maxIterations: 18,
      maxSubCalls: 24,
      subCallsUsed: 0,
      visitedSpans: [[1, 11]],
      actionHistoryHashes: [],
      scratchpad: { constant: "L-smooth" },
      emittedComments: [],
      trace: [
        {
          stepIndex: 0,
          depth: 0,
          action: { tool: "list_sections", maxDepth: 3 },
          resultSummary: "Listed 2 sections.",
          tokensIn: 120,
          tokensOut: 40,
          latencyMs: 12,
        },
      ],
      completed: true,
    },
    citationReports: review.citationReports,
    scoutFindings: review.scoutFindings,
    skepticDropped: [
      {
        comment: {
          commentId: "c_dropped",
          severity: "MAJOR",
          category: "clarity",
          summary: "False positive dropped by skeptic",
          bodyMarkdown: "Already addressed in Appendix.",
          anchorStatus: "UNANCHORED",
          sourceAgents: ["reviewer:seg_1"],
          skepticVerdict: "SKIPPED",
        },
        refutationReason: "Found proof in Appendix A.",
      },
    ],
    nodeTraces: review.telemetry.nodeTraces,
    failoverEvents: [],
    updatedAt: "2026-12-23T00:00:01.000Z",
  };

  return { doc, review, checkpoint };
}

describe("ReviewWorkspace Split-Pane Sync & 7 Inspector Tabs", () => {
  beforeEach(async () => {
    bindInMemoryTablesToRealDb(db);
    const { doc, review, checkpoint } = seedReviewFixtures();
    await db.documents.put({
      docId: doc.docId,
      sha256: doc.sha256,
      doc,
      updatedAt: doc.createdAt,
    });
    await db.reviews.put({
      reviewId: review.reviewId,
      docId: doc.docId,
      result: review,
      updatedAt: review.createdAt,
    });
    await db.checkpoints.put({
      runId: checkpoint.runId,
      reviewId: review.reviewId,
      docId: doc.docId,
      checkpoint,
      updatedAt: checkpoint.updatedAt,
    });
  });

  it("syncs PDF highlights <-> comment cards bidirectionally across zoom levels and renders all 7 inspector tabs", async () => {
    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/review/rev_ws_1"]}>
            {children}
          </MemoryRouter>
        )}
      />,
    );

    // Wait for seeded review & PDF highlight on page 1
    const highlightP1 = await screen.findByTestId("pdf-highlight-c_p1");
    expect(highlightP1).toBeInTheDocument();
    expect(screen.getByTestId("unanchored-issues-bucket")).toHaveTextContent(
      /Provide hyperparameter seed table/i,
    );

    // Zoom to 150% and verify highlight remains synced & stage scales
    const zoomSelect = screen.getByTestId("pdf-zoom-select");
    fireEvent.change(zoomSelect, { target: { value: "1.5" } });
    expect(screen.getByTestId("pdf-page-stage")).toHaveStyle({
      width: `${Math.round(612 * 1.5)}px`,
    });

    // Click PDF highlight -> selects comment card c_p1
    fireEvent.click(highlightP1);
    expect(screen.getByTestId("comment-card-c_p1")).toHaveAttribute(
      "data-selected",
      "true",
    );

    // Click comment card c_p2 (on page 2) -> jumps viewer to Page 2 and highlights c_p2
    fireEvent.click(screen.getByTestId("comment-card-c_p2"));
    await waitFor(() => {
      expect(screen.getByTestId("pdf-page-indicator")).toHaveTextContent("Page 2 / 2");
      expect(screen.getByTestId("pdf-highlight-c_p2")).toHaveAttribute(
        "data-selected",
        "true",
      );
    });

    // Check remaining 6 tabs
    fireEvent.click(screen.getByRole("tab", { name: /Summary Report/i }));
    expect(screen.getByTestId("summary-report-html")).toHaveTextContent(
      /Convergence bound holds/i,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Markdown IR/i }));
    expect(screen.getByText(/Fidelity:/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Citations & Tables/i }));
    expect(screen.getByText(/Vaswani et al\./i)).toBeInTheDocument();
    expect(screen.getByText(/ROW_SUM_MISMATCH/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Scout/i }));
    expect(screen.getByText(/AdamW Decoupled Weight Decay/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Ask Doc/i }));
    expect(screen.getByLabelText(/Ask document question/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Agent Trace/i }));
    expect(screen.getByText(/False positive dropped by skeptic/i)).toBeInTheDocument();
    expect(screen.getByText(/RLM Recursive Call Tree/i)).toBeInTheDocument();
  });
});
