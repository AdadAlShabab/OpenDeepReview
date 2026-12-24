import {
  generateChecklistExports,
  generateRebuttalMarkdown,
} from "@opendeepreview/core/pipeline";
import {
  ReviewResultSchema,
  type NormalizedDocument,
  type ReviewResult,
  type RevisionTriage,
  type VersionDiffItem,
} from "@opendeepreview/core/schemas";
import type { KeyPoolRouter } from "@opendeepreview/core/providers";
import { escapeHtml, renderSafeMarkdownWithKatex } from "./sanitize.js";

export function triggerBrowserDownload(
  fileName: string,
  content: string | Blob,
  mimeType = "text/plain;charset=utf-8",
): void {
  const blob =
    content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportMarkdownReport(
  review: ReviewResult,
  doc?: NormalizedDocument,
): string {
  const title = doc?.title ?? review.docId;
  const lines: string[] = [
    `# OpenDeepReview Report — ${title}`,
    "",
    `- **Review ID:** ${review.reviewId}`,
    `- **Domain Profile:** ${review.domainProfile}`,
    `- **Depth Preset:** ${review.topology}`,
    `- **Context Mode:** ${review.contextModeUsed}`,
    `- **Status:** ${review.status}`,
    `- **Created:** ${review.createdAt}`,
    "",
    "---",
    "",
    review.reviewMarkdown,
    "",
    "---",
    "",
    `## Anchored Comments (${review.anchoredComments.length})`,
    "",
  ];

  for (const c of review.anchoredComments) {
    lines.push(`### [${c.severity}] ${c.summary}`);
    lines.push(`- **Category:** ${c.category} | **Anchor:** ${c.anchorStatus}`);
    if (c.location) {
      if (c.location.kind === "pdf") {
        lines.push(`- **Location:** Page ${c.location.pageNumber} — "${c.location.quoteSelector.exact}"`);
      } else if (c.location.kind === "slide") {
        lines.push(`- **Location:** Slide ${c.location.slideNumber} — "${c.location.quoteSelector.exact}"`);
      } else {
        lines.push(`- **Location:** Lines ${c.location.firstLine}-${c.location.lastLine}`);
      }
    }
    lines.push("");
    lines.push(c.bodyMarkdown);
    if (c.suggestedEdit) {
      lines.push("");
      lines.push(`> **Suggested Edit:** ${c.suggestedEdit}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function exportJsonReport(review: ReviewResult): string {
  const validated = ReviewResultSchema.parse(review);
  return JSON.stringify(validated, null, 2);
}

export function exportBibtexPatch(review: ReviewResult): string {
  const entries = review.citationReports
    .map((cr) => cr.retrievedBibtex?.trim())
    .filter((b): b is string => Boolean(b && b.length > 0));

  if (entries.length === 0) {
    return "% No verified BibTeX entries available in this review.\n";
  }
  return `${entries.join("\n\n")}\n`;
}

export function exportChecklist(
  review: ReviewResult,
  triages: readonly RevisionTriage[] = [],
): { markdown: string; csv: string } {
  return generateChecklistExports(review, triages);
}

export async function exportRebuttalLetter(
  docTitle: string,
  review: ReviewResult,
  triages: RevisionTriage[],
  router?: KeyPoolRouter,
): Promise<string> {
  return generateRebuttalMarkdown({
    docTitle,
    review,
    triages,
    router,
  });
}

export function exportVersionDiffMarkdown(
  v1DocTitle: string,
  v2DocTitle: string,
  items: readonly VersionDiffItem[],
): string {
  const counts = {
    RESOLVED: items.filter((i) => i.status === "RESOLVED").length,
    PARTIALLY_RESOLVED: items.filter((i) => i.status === "PARTIALLY_RESOLVED").length,
    UNRESOLVED: items.filter((i) => i.status === "UNRESOLVED").length,
    REGRESSED: items.filter((i) => i.status === "REGRESSED").length,
    NEW_ISSUE: items.filter((i) => i.status === "NEW_ISSUE").length,
  };

  const lines: string[] = [
    `# Changes Since v1 — ${v1DocTitle} → ${v2DocTitle}`,
    "",
    `- **Resolved:** ${counts.RESOLVED}`,
    `- **Partially Resolved:** ${counts.PARTIALLY_RESOLVED}`,
    `- **Unresolved:** ${counts.UNRESOLVED}`,
    `- **Regressed:** ${counts.REGRESSED}`,
    `- **New Issues:** ${counts.NEW_ISSUE}`,
    "",
  ];

  for (const item of items) {
    lines.push(`## [${item.status}] ${item.sectionPath ?? item.diffId}`);
    lines.push(`- **Confidence:** ${(item.confidence * 100).toFixed(0)}%`);
    if (item.evidenceQuote) {
      lines.push(`- **v2 Evidence:** "${item.evidenceQuote}"`);
    }
    lines.push("");
    lines.push(item.explanation);
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Generates a self-contained, strictly sanitized standalone HTML report.
 * Passes all Markdown/user strings through DOMPurify + HTML-entity escaping
 * and emits ZERO <script> tags.
 */
export function exportStandaloneHtml(
  review: ReviewResult,
  doc?: NormalizedDocument,
  triages: readonly RevisionTriage[] = [],
): string {
  const title = escapeHtml(doc?.title ?? review.docId);
  const triageMap = new Map(triages.map((t) => [t.commentId, t]));
  const summaryHtml = renderSafeMarkdownWithKatex(review.reviewMarkdown);

  const commentsHtml = review.anchoredComments
    .map((c) => {
      const triage = triageMap.get(c.commentId);
      const safeBody = renderSafeMarkdownWithKatex(c.bodyMarkdown);
      const safeSuggested = c.suggestedEdit
        ? `<div class="suggested"><strong>Suggested Edit:</strong> ${renderSafeMarkdownWithKatex(c.suggestedEdit)}</div>`
        : "";
      const quote =
        c.location?.kind === "pdf" || c.location?.kind === "slide"
          ? c.location.quoteSelector.exact
          : c.location?.kind === "text"
            ? c.location.quotedLinePreview
            : c.quoteHint?.exact ?? "";
      const locBadge =
        c.location?.kind === "pdf"
          ? `Page ${c.location.pageNumber}`
          : c.location?.kind === "slide"
            ? `Slide ${c.location.slideNumber}`
            : c.location?.kind === "text"
              ? `Lines ${c.location.firstLine}-${c.location.lastLine}`
              : "Unanchored";

      return `<article class="card severity-${escapeHtml(c.severity.toLowerCase())}">
  <header class="card-header">
    <span class="badge badge-${escapeHtml(c.severity.toLowerCase())}">${escapeHtml(c.severity)}</span>
    <span class="meta">${escapeHtml(c.category)} · ${escapeHtml(locBadge)}${triage ? ` · Triage: ${escapeHtml(triage.status)}` : ""}</span>
  </header>
  <h3>${escapeHtml(c.summary)}</h3>
  ${quote ? `<blockquote class="quote">${escapeHtml(quote)}</blockquote>` : ""}
  <div class="body">${safeBody}</div>
  ${safeSuggested}
</article>`;
    })
    .join("\n");

  const citationsHtml = review.citationReports
    .map(
      (cr) => `<tr>
  <td>[${cr.refNum}]</td>
  <td>${escapeHtml(cr.finalVerdict)}</td>
  <td>${escapeHtml(cr.rawReference)}</td>
</tr>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
  <title>OpenDeepReview — ${title}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 920px; margin: 2rem auto; padding: 0 1.25rem; color: #1c1917; background: #fafaf9; line-height: 1.6; }
    header.doc-head { border-bottom: 1px solid #d6d3d1; padding-bottom: 1rem; margin-bottom: 1.5rem; }
    h1 { font-size: 1.65rem; margin: 0 0 0.4rem; }
    .meta-row { font-size: 0.875rem; color: #57534e; }
    .card { background: #fff; border: 1px solid #e7e5e4; border-left-width: 4px; border-radius: 8px; padding: 1rem 1.2rem; margin-bottom: 1rem; }
    .severity-critical { border-left-color: #dc2626; }
    .severity-major { border-left-color: #d97706; }
    .severity-minor { border-left-color: #2563eb; }
    .severity-suggestion { border-left-color: #64748b; }
    .badge { display: inline-block; padding: 0.12rem 0.5rem; border-radius: 999px; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; margin-right: 0.5rem; }
    .badge-critical { background: #fee2e2; color: #991b1b; }
    .badge-major { background: #fef3c7; color: #92400e; }
    .badge-minor { background: #dbeafe; color: #1e40af; }
    .badge-suggestion { background: #f1f5f9; color: #334155; }
    .meta { font-size: 0.8rem; color: #57534e; }
    .quote { border-left: 3px solid #d6d3d1; padding-left: 0.75rem; color: #44403c; font-style: italic; margin: 0.5rem 0; }
    .suggested { background: #f5f5f4; padding: 0.65rem 0.85rem; border-radius: 6px; margin-top: 0.6rem; font-size: 0.9rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: 0.875rem; background: #fff; }
    th, td { border: 1px solid #e7e5e4; padding: 0.5rem; text-align: left; }
    th { background: #f5f5f4; }
  </style>
</head>
<body>
  <header class="doc-head">
    <h1>OpenDeepReview Report — ${title}</h1>
    <div class="meta-row">
      Review ID: ${escapeHtml(review.reviewId)} · Profile: ${escapeHtml(review.domainProfile)} · Depth: ${escapeHtml(review.topology)} · Context: ${escapeHtml(review.contextModeUsed)}
    </div>
  </header>
  <section>
    <h2>Executive Summary</h2>
    <div>${summaryHtml}</div>
  </section>
  <section>
    <h2>Anchored Review Comments (${review.anchoredComments.length})</h2>
    ${commentsHtml || "<p>No anchored comments.</p>"}
  </section>
  ${
    review.citationReports.length > 0
      ? `<section>
    <h2>Citation Audit (${review.citationReports.length})</h2>
    <table>
      <thead><tr><th>Ref</th><th>Verdict</th><th>Reference</th></tr></thead>
      <tbody>${citationsHtml}</tbody>
    </table>
  </section>`
      : ""
  }
</body>
</html>`;
}
