import { useState } from "react";
import type {
  AnchoredReviewComment,
  NormalizedDocument,
} from "@opendeepreview/core/schemas";
import { AlertCircle, FileCode, FileText, Presentation } from "lucide-react";
import { PdfDocumentViewer } from "./PdfDocumentViewer.js";
import { SlideDeckViewer } from "./SlideDeckViewer.js";
import { TextDocumentViewer } from "./TextDocumentViewer.js";

export interface DocumentViewerPaneProps {
  doc: NormalizedDocument;
  blob?: Blob;
  comments: AnchoredReviewComment[];
  selectedCommentId?: string;
  activePage: number;
  activeSlide: number;
  onPageChange: (page: number) => void;
  onSlideChange: (slide: number) => void;
  onSelectComment: (commentId: string) => void;
}

export function DocumentViewerPane({
  doc,
  blob,
  comments,
  selectedCommentId,
  activePage,
  activeSlide,
  onPageChange,
  onSlideChange,
  onSelectComment,
}: DocumentViewerPaneProps) {
  const hasPdf = doc.format === "pdf" || Boolean(doc.pageTexts?.length);
  const hasSlides = doc.format === "pptx" || Boolean(doc.slideTexts?.length);

  const [forcedSourceView, setForcedSourceView] = useState(false);

  const unanchoredComments = comments.filter(
    (c) => c.anchorStatus === "UNANCHORED" || !c.location,
  );

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-xs dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between border-b border-stone-200 px-3 py-2 text-xs dark:border-slate-800">
        <div className="flex items-center gap-2 font-semibold">
          {hasPdf && !forcedSourceView ? (
            <FileText className="h-4 w-4 text-rose-600" />
          ) : hasSlides && !forcedSourceView ? (
            <Presentation className="h-4 w-4 text-amber-600" />
          ) : (
            <FileCode className="h-4 w-4 text-sky-600" />
          )}
          <span className="truncate max-w-[260px]">{doc.title}</span>
        </div>

        {(hasPdf || hasSlides) && (
          <button
            type="button"
            onClick={() => setForcedSourceView((v) => !v)}
            className="rounded-lg border border-stone-300 bg-stone-50 px-2.5 py-1 text-[11px] font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700"
          >
            {forcedSourceView
              ? hasPdf
                ? "PDF Page View"
                : "Slide View"
              : "Source Line View"}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1">
        {hasPdf && !forcedSourceView ? (
          <PdfDocumentViewer
            doc={doc}
            blob={blob}
            comments={comments}
            selectedCommentId={selectedCommentId}
            activePage={activePage}
            onPageChange={onPageChange}
            onSelectComment={onSelectComment}
          />
        ) : hasSlides && !forcedSourceView ? (
          <SlideDeckViewer
            doc={doc}
            comments={comments}
            selectedCommentId={selectedCommentId}
            activeSlide={activeSlide}
            onSlideChange={onSlideChange}
            onSelectComment={onSelectComment}
          />
        ) : (
          <TextDocumentViewer
            doc={doc}
            comments={comments}
            selectedCommentId={selectedCommentId}
            onSelectComment={onSelectComment}
          />
        )}
      </div>

      {/* Unanchored / Global Issues Bucket */}
      {unanchoredComments.length > 0 && (
        <div
          data-testid="unanchored-issues-bucket"
          className="border-t border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900/90"
        >
          <div className="flex items-center gap-1.5 font-semibold text-stone-700 dark:text-slate-300">
            <AlertCircle className="h-3.5 w-3.5 text-amber-600" />
            Unanchored / Global Issues ({unanchoredComments.length})
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {unanchoredComments.map((c) => (
              <button
                key={c.commentId}
                type="button"
                onClick={() => onSelectComment(c.commentId)}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                  c.commentId === selectedCommentId
                    ? "border-stone-900 bg-stone-900 text-white dark:border-amber-500 dark:bg-amber-500 dark:text-slate-950"
                    : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                }`}
              >
                [{c.severity}] {c.summary.slice(0, 40)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
