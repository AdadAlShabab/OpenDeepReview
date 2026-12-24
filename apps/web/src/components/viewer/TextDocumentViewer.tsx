import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AnchoredReviewComment,
  NormalizedDocument,
  Severity,
} from "@opendeepreview/core/schemas";
import { sanitizeHtml } from "../../state/sanitize.js";

const LINE_SEVERITY_CLASSES: Record<Severity, string> = {
  CRITICAL: "bg-rose-500/15 border-l-4 border-rose-500",
  MAJOR: "bg-amber-500/15 border-l-4 border-amber-500",
  MINOR: "bg-blue-500/15 border-l-4 border-blue-500",
  SUGGESTION: "bg-slate-500/15 border-l-4 border-slate-400",
};

export interface TextDocumentViewerProps {
  doc: NormalizedDocument;
  comments: AnchoredReviewComment[];
  selectedCommentId?: string;
  onSelectComment: (commentId: string) => void;
}

export function TextDocumentViewer({
  doc,
  comments,
  selectedCommentId,
  onSelectComment,
}: TextDocumentViewerProps) {
  const [viewMode, setViewMode] = useState<"lines" | "html">(
    doc.sanitizedHtmlPreview ? "lines" : "lines",
  );

  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const lines = useMemo(() => doc.markdownIR.split(/\r?\n/), [doc.markdownIR]);

  // Map line -> comments spanning that line
  const lineCommentsMap = useMemo(() => {
    const map = new Map<number, AnchoredReviewComment[]>();
    for (const c of comments) {
      if (c.location?.kind === "text") {
        for (
          let l = c.location.firstLine;
          l <= Math.min(c.location.lastLine, lines.length);
          l++
        ) {
          const arr = map.get(l) ?? [];
          arr.push(c);
          map.set(l, arr);
        }
      }
    }
    return map;
  }, [comments, lines.length]);

  const selectedComment = useMemo(
    () => comments.find((c) => c.commentId === selectedCommentId),
    [comments, selectedCommentId],
  );

  useEffect(() => {
    if (selectedComment?.location?.kind === "text") {
      const targetEl = lineRefs.current.get(selectedComment.location.firstLine);
      if (targetEl && typeof targetEl.scrollIntoView === "function") {
        targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }, [selectedComment]);

  const safeHtmlPreview = useMemo(
    () => (doc.sanitizedHtmlPreview ? sanitizeHtml(doc.sanitizedHtmlPreview) : ""),
    [doc.sanitizedHtmlPreview],
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
        <span className="font-medium text-stone-700 dark:text-slate-300">
          {doc.fileName} ({lines.length} lines)
        </span>
        {doc.sanitizedHtmlPreview && (
          <div className="flex rounded-lg border border-stone-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setViewMode("lines")}
              className={`rounded px-2 py-0.5 ${
                viewMode === "lines"
                  ? "bg-stone-900 text-white dark:bg-amber-500 dark:text-slate-950"
                  : ""
              }`}
            >
              Source Lines
            </button>
            <button
              type="button"
              onClick={() => setViewMode("html")}
              className={`rounded px-2 py-0.5 ${
                viewMode === "html"
                  ? "bg-stone-900 text-white dark:bg-amber-500 dark:text-slate-950"
                  : ""
              }`}
            >
              HTML Preview
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-auto bg-white dark:bg-slate-950">
        {viewMode === "html" && safeHtmlPreview ? (
          <div
            className="odr-prose p-6"
            dangerouslySetInnerHTML={{ __html: safeHtmlPreview }}
          />
        ) : (
          <div className="font-mono text-xs leading-6">
            {lines.map((lineText, idx) => {
              const lineNum = idx + 1;
              const hits = lineCommentsMap.get(lineNum) ?? [];
              const primary = hits[0];
              const isSelected = hits.some(
                (h) => h.commentId === selectedCommentId,
              );

              return (
                <div
                  key={lineNum}
                  ref={(el) => {
                    if (el) lineRefs.current.set(lineNum, el);
                    else lineRefs.current.delete(lineNum);
                  }}
                  data-line={lineNum}
                  data-highlighted={primary ? "true" : "false"}
                  onClick={() => {
                    if (primary) onSelectComment(primary.commentId);
                  }}
                  className={`flex items-start gap-3 px-3 py-0.5 ${
                    primary
                      ? `${LINE_SEVERITY_CLASSES[primary.severity]} cursor-pointer`
                      : "hover:bg-stone-50 dark:hover:bg-slate-900/60"
                  } ${isSelected ? "ring-1 ring-inset ring-stone-900 dark:ring-amber-400" : ""}`}
                >
                  <span className="w-10 shrink-0 select-none text-right text-[11px] text-stone-400 dark:text-slate-600">
                    {lineNum}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                    {lineText || " "}
                  </span>
                  {hits.length > 0 && (
                    <span className="shrink-0 rounded bg-stone-900/10 px-1.5 py-0.5 text-[10px] font-semibold dark:bg-white/10">
                      {hits.length}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
