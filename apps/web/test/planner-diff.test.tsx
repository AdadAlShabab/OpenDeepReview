import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedDocument, ReviewResult } from "@opendeepreview/core/schemas";
import { App } from "../src/App.js";
import { clearSessionKeys, db, saveSessionKeys } from "../src/db/index.js";
import { createKeyPoolEntry } from "../src/state/review-coordinator.js";
import { bindInMemoryTablesToRealDb } from "./in-memory-db.js";

function seedV1Data(): { doc: NormalizedDocument; review: ReviewResult } {
  const doc: NormalizedDocument = {
    docId: "doc_v1",
    versionNumber: 1,
    sha256: "sha_v1",
    title: "Service MSA v1",
    format: "markdown",
    fileName: "msa-v1.md",
    byteSize: 120,
    lineCount: 6,
    estimatedTokens: 40,
    rawText: "# Liability\nLiability is capped at $10,000.",
    markdownIR: "# Liability\nLiability is capped at $10,000.\n",
    sourceSpanMap: [],
    sections: [
      {
        sectionId: "sec_1",
        title: "Liability",
        level: 1,
        mdStartLine: 1,
        mdEndLine: 2,
        tokenEstimate: 15,
        densityScore: 0.2,
      },
    ],
    tables: [],
    rawReferences: [],
    bibtexEntries: [],
    definedTerms: [],
    labels: [],
    createdAt: "2026-12-23T00:00:00.000Z",
  };

  const review: ReviewResult = {
    reviewId: "rev_v1",
    docId: doc.docId,
    topology: "MID",
    domainProfile: "corporate-legal",
    contextModeUsed: "GLOBAL",
    status: "COMPLETED",
    reviewMarkdown: "# Legal Summary\nLiability cap inconsistency.",
    anchoredComments: [
      {
        commentId: "c_cap",
        severity: "CRITICAL",
        category: "liability",
        summary: "Conflicting liability cap threshold",
        bodyMarkdown: "Clarify whether cap is $10,000 or 12 months fees.",
        anchorStatus: "EXACT",
        location: {
          kind: "text",
          firstLine: 2,
          lastLine: 2,
          quotedLinePreview: "Liability is capped at $10,000.",
        },
        quoteHint: { exact: "Liability is capped at $10,000." },
        sourceAgents: ["reviewer:seg_1"],
        skepticVerdict: "SKIPPED",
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
    createdAt: "2026-12-23T00:00:00.000Z",
  };

  return { doc, review };
}

describe("RevisionPlannerView & VersionDiffView", () => {
  beforeEach(async () => {
    bindInMemoryTablesToRealDb(db);
    clearSessionKeys();
    const { doc, review } = seedV1Data();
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
  });

  afterEach(() => {
    delete (globalThis as { __ODR_FETCH__?: unknown }).__ODR_FETCH__;
  });

  it("persists triage decisions, owner, and response notes in Revision Planner", async () => {
    const view = render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/review/rev_v1/plan"]}>
            {children}
          </MemoryRouter>
        )}
      />,
    );

    const fixBtn = await screen.findByTestId("triage-btn-c_cap-FIXED");
    fireEvent.click(fixBtn);
    fireEvent.change(screen.getByLabelText(/Owner for Conflicting liability cap/i), {
      target: { value: "Legal Counsel" },
    });
    fireEvent.change(
      screen.getByLabelText(/Response note for Conflicting liability cap/i),
      { target: { value: "Unified cap at 12 months fees." } },
    );

    await waitFor(() => {
      expect(screen.getByTestId("planner-progress-text")).toHaveTextContent(
        "1/1 Critical & Major issues addressed",
      );
    });

    // Unmount and remount to verify Dexie persistence
    view.unmount();

    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/review/rev_v1/plan"]}>
            {children}
          </MemoryRouter>
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("planner-progress-text")).toHaveTextContent(
        "1/1 Critical & Major issues addressed",
      );
      expect(
        screen.getByDisplayValue("Unified cap at 12 months fees."),
      ).toBeInTheDocument();
    });
  });

  it("runs v1-to-v2 Version Diff and renders resolution scorecard", async () => {
    const key = createKeyPoolEntry({
      provider: "openrouter",
      apiKey: "sk-mock-diff",
      label: "Mock Key",
      model: "openrouter/free",
    });
    saveSessionKeys([key]);

    // Mock OpenAI-compat fetch responses for diff check + delta section review
    (globalThis as { __ODR_FETCH__?: typeof fetch }).__ODR_FETCH__ = async (
      _url,
      init,
    ) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      const isDelta = bodyStr.includes("NEW issues introduced in v2");
      const payload = isDelta
        ? {
            newIssues: [
              {
                summary: "Indemnity carve-out lacks notice deadline",
                explanation: "Added clause omits 15-day notice requirement.",
                evidenceQuote: "Indemnity applies without notice.",
                confidence: 0.85,
                sectionPath: "Liability",
              },
            ],
          }
        : {
            status: "RESOLVED",
            confidence: 0.95,
            evidenceQuote: "Liability is capped at 12 months of fees.",
            explanation: "The v2 contract unified the liability cap cleanly.",
            sectionPath: "Liability",
          };

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 40, completion_tokens: 25 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    render(
      <App
        RouterComponent={({ children }) => (
          <MemoryRouter initialEntries={["/review/rev_v1/diff"]}>
            {children}
          </MemoryRouter>
        )}
      />,
    );

    const v2Input = await screen.findByTestId("v2-upload-input");
    const v2File = new File(
      [
        "# Liability\nLiability is capped at 12 months of fees.\nIndemnity applies without notice.\n",
      ],
      "msa-v2.md",
      { type: "text/markdown" },
    );

    fireEvent.change(v2Input, { target: { files: [v2File] } });

    const runBtn = await screen.findByTestId("run-diff-btn");
    await waitFor(() => expect(runBtn).not.toBeDisabled());
    fireEvent.click(runBtn);

    const scorecard = await screen.findByTestId("diff-scorecard");
    expect(scorecard).toBeInTheDocument();
    expect(screen.getByText(/The v2 contract unified the liability cap cleanly/i)).toBeInTheDocument();
    expect(screen.getByText(/Indemnity carve-out lacks notice deadline/i)).toBeInTheDocument();
  });
});
