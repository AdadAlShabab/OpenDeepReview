import type { KeyPoolRouter } from "../providers/index.js";
import type {
  AnchoredReviewComment,
  ReviewResult,
  RevisionTriage,
} from "../schemas/index.js";
import { buildRebuttalPrompt } from "./prompts/index.js";

export interface GenerateRebuttalOptions {
  docTitle: string;
  review: ReviewResult;
  triages: RevisionTriage[];
  router?: KeyPoolRouter;
}

export async function generateRebuttalMarkdown(
  options: GenerateRebuttalOptions,
): Promise<string> {
  const triageMap = new Map(options.triages.map((t) => [t.commentId, t]));

  if (options.router) {
    try {
      const { systemInstruction, prompt } = buildRebuttalPrompt({
        docTitle: options.docTitle,
        comments: options.review.anchoredComments,
        triages: options.triages,
      });
      const res = await options.router.generateText({
        role: "synthesizer",
        prompt,
        systemInstruction,
        thinkingLevel: "low",
      });
      if (res.text.trim().length > 0) {
        return res.text.trim();
      }
    } catch {
      // Deterministic fallback below
    }
  }

  const lines: string[] = [
    `# Author Response & Rebuttal Letter — ${options.docTitle}`,
    "",
    `Generated: ${new Date().toISOString()}`,
    `Review ID: ${options.review.reviewId}`,
    "",
    "We thank the reviewers for their detailed, constructive feedback. Below is our point-by-point response:",
    "",
  ];

  for (let i = 0; i < options.review.anchoredComments.length; i++) {
    const comment = options.review.anchoredComments[i];
    const triage = triageMap.get(comment.commentId);
    const status = triage?.status ?? "UNTRIAGED";
    const note = triage?.note?.trim() || "(Pending author response.)";

    lines.push(
      `## ${i + 1}. [${comment.severity}] ${comment.summary} (${status})`,
    );
    lines.push("");
    lines.push(`**Reviewer Comment (${comment.category}):** ${comment.bodyMarkdown}`);
    lines.push("");
    lines.push(`**Author Response:** ${note}`);
    lines.push("");
  }

  return lines.join("\n");
}

function escapeCsvCell(value: string): string {
  const neutralized = /^[=+\-@]/.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function formatLocationLabel(comment: AnchoredReviewComment): string {
  const loc = comment.location;
  if (!loc) return comment.pageHint ? `Page ${comment.pageHint}` : "Unanchored";
  if (loc.kind === "pdf") return `Page ${loc.pageNumber}`;
  if (loc.kind === "slide") return `Slide ${loc.slideNumber}`;
  return `Lines ${loc.firstLine}-${loc.lastLine}`;
}

export interface ChecklistExportResult {
  markdown: string;
  csv: string;
}

export function generateChecklistExports(
  review: ReviewResult,
  triages: readonly RevisionTriage[] = [],
): ChecklistExportResult {
  const triageMap = new Map(triages.map((t) => [t.commentId, t]));

  const sorted = [...review.anchoredComments].sort((a, b) => {
    const pa = triageMap.get(a.commentId)?.priorityOrder ?? Number.MAX_SAFE_INTEGER;
    const pb = triageMap.get(b.commentId)?.priorityOrder ?? Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });

  const mdLines: string[] = [
    `# Revision Checklist (${review.reviewId})`,
    "",
  ];

  const csvRows: string[] = [
    [
      "commentId",
      "severity",
      "category",
      "location",
      "status",
      "owner",
      "priorityOrder",
      "summary",
      "note",
    ].join(","),
  ];

  for (const comment of sorted) {
    const triage = triageMap.get(comment.commentId);
    const status = triage?.status ?? "UNTRIAGED";
    const checked = status === "FIXED" ? "x" : " ";
    const loc = formatLocationLabel(comment);
    const owner = triage?.owner ?? "";
    const note = triage?.note ?? "";

    mdLines.push(
      `- [${checked}] **[${comment.severity}]** (${comment.category}, ${loc}) ${comment.summary} — *${status}*${owner ? ` (Owner: ${owner})` : ""}${note ? `\n  - Note: ${note}` : ""}`,
    );

    csvRows.push(
      [
        escapeCsvCell(comment.commentId),
        escapeCsvCell(comment.severity),
        escapeCsvCell(comment.category),
        escapeCsvCell(loc),
        escapeCsvCell(status),
        escapeCsvCell(owner),
        escapeCsvCell(
          triage?.priorityOrder !== undefined ? String(triage.priorityOrder) : "",
        ),
        escapeCsvCell(comment.summary),
        escapeCsvCell(note),
      ].join(","),
    );
  }

  return {
    markdown: mdLines.join("\n"),
    csv: csvRows.join("\n"),
  };
}
