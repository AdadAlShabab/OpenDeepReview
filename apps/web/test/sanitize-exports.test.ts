import { describe, expect, it } from "vitest";
import type { NormalizedDocument, ReviewResult } from "@opendeepreview/core/schemas";
import { exportStandaloneHtml } from "../src/state/exports.js";
import { renderSafeMarkdownWithKatex, sanitizeHtml } from "../src/state/sanitize.js";

describe("DOMPurify XSS Sanitization & Standalone HTML Export", () => {
  it("strips <script>, event handlers, iframes, and javascript: URIs from Markdown and HTML", () => {
    const maliciousMd = [
      "# Malicious Heading <script>alert('xss')</script>",
      "",
      `<img src="x" onerror="alert(1)" />`,
      "",
      `[Click me](javascript:alert('xss2'))`,
      "",
      `<iframe src="https://evil.example"></iframe>`,
      "",
      "Valid inline math $E = mc^2$ and display math:",
      "",
      "$$\\alpha + \\beta = \\gamma$$",
    ].join("\n");

    const safeHtml = renderSafeMarkdownWithKatex(maliciousMd);
    expect(safeHtml).not.toContain("<script");
    expect(safeHtml).not.toContain("onerror");
    expect(safeHtml).not.toContain("javascript:");
    expect(safeHtml).not.toContain("<iframe");
    expect(safeHtml).toContain("katex");

    const directDirty = `<div onload="evil()"><script>steal()</script><a href="javascript:void(0)">bad</a><p>ok</p></div>`;
    const directClean = sanitizeHtml(directDirty);
    expect(directClean).not.toContain("<script");
    expect(directClean).not.toContain("onload");
    expect(directClean).not.toContain("javascript:");
    expect(directClean).toContain("<p>ok</p>");
  });

  it("emits zero <script> tags and sanitizes XSS payloads in standalone HTML export", () => {
    const doc: NormalizedDocument = {
      docId: "doc_xss",
      versionNumber: 1,
      sha256: "sha_xss",
      title: `Paper <script>alert("title")</script>`,
      format: "markdown",
      fileName: "xss.md",
      byteSize: 100,
      lineCount: 4,
      estimatedTokens: 20,
      rawText: "Body",
      markdownIR: "# Body\n",
      sourceSpanMap: [],
      sections: [],
      tables: [],
      rawReferences: [],
      bibtexEntries: [],
      definedTerms: [],
      labels: [],
      createdAt: "2026-12-23T00:00:00.000Z",
    };

    const review: ReviewResult = {
      reviewId: "rev_xss",
      docId: doc.docId,
      topology: "LOW",
      domainProfile: "academic-ml",
      contextModeUsed: "GLOBAL",
      status: "COMPLETED",
      reviewMarkdown: `## Report\n<script>fetch("https://evil.test")</script>\n<img src=x onerror=alert(2)>`,
      anchoredComments: [
        {
          commentId: "c_xss",
          severity: "CRITICAL",
          category: "security",
          summary: `Issue <script>alert(3)</script>`,
          bodyMarkdown: `Body <a href="javascript:alert(4)">link</a> <svg onload="alert(5)"></svg>`,
          suggestedEdit: `Fix <script>alert(6)</script>`,
          anchorStatus: "UNANCHORED",
          sourceAgents: ["reviewer:seg_1"],
          skepticVerdict: "SKIPPED",
        },
      ],
      citationReports: [],
      scoutFindings: [],
      tableAudits: [],
      telemetry: {
        totalInputTokens: 10,
        totalOutputTokens: 10,
        totalCostUsd: 0,
        totalDurationMs: 10,
        callsCount: 1,
        skepticDroppedCount: 0,
        failoverEvents: [],
        nodeTraces: [],
      },
      createdAt: "2026-12-23T00:00:00.000Z",
    };

    const html = exportStandaloneHtml(review, doc);
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html.toLowerCase()).not.toContain("onerror=");
    expect(html.toLowerCase()).not.toContain("onload=");
    expect(html.toLowerCase()).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;");
  });
});
