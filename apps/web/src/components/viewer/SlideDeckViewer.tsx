import { useMemo, useState } from "react";
import type {
  AnchoredReviewComment,
  NormalizedDocument,
  Severity,
} from "@opendeepreview/core/schemas";
import { ChevronLeft, ChevronRight, StickyNote } from "lucide-react";

const SLIDE_BADGE: Record<Severity, string> = {
  CRITICAL: "border-rose-400 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200",
  MAJOR: "border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200",
  MINOR: "border-blue-400 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-200",
  SUGGESTION: "border-slate-300 bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200",
};

export interface SlideDeckViewerProps {
  doc: NormalizedDocument;
  comments: AnchoredReviewComment[];
  selectedCommentId?: string;
  activeSlide: number;
  onSlideChange: (slide: number) => void;
  onSelectComment: (commentId: string) => void;
}

export function SlideDeckViewer({
  doc,
  comments,
  selectedCommentId,
  activeSlide,
  onSlideChange,
  onSelectComment,
}: SlideDeckViewerProps) {
  const [notesOpen, setNotesOpen] = useState(true);
  const slides = doc.slideTexts ?? [];
  const totalSlides = Math.max(1, slides.length);
  const current = useMemo(
    () => slides.find((s) => s.slideNumber === activeSlide) ?? slides[0],
    [activeSlide, slides],
  );

  const slideComments = useMemo(
    () =>
      comments.filter(
        (c) => c.location?.kind === "slide" && c.location.slideNumber === activeSlide,
      ),
    [activeSlide, comments],
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSlideChange(Math.max(1, activeSlide - 1))}
            disabled={activeSlide <= 1}
            aria-label="Previous slide"
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="px-1.5 font-medium">
            Slide {activeSlide} / {totalSlides}
          </span>
          <button
            type="button"
            onClick={() => onSlideChange(Math.min(totalSlides, activeSlide + 1))}
            disabled={activeSlide >= totalSlides}
            aria-label="Next slide"
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => setNotesOpen((v) => !v)}
          className="inline-flex items-center gap-1 rounded border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium dark:border-slate-700 dark:bg-slate-800"
        >
          <StickyNote className="h-3.5 w-3.5" />
          {notesOpen ? "Hide Speaker Notes" : "Show Speaker Notes"}
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-auto bg-stone-100 p-4 dark:bg-slate-950">
        {current ? (
          <div className="mx-auto max-w-2xl rounded-xl border border-stone-300 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-stone-400">
              Slide {current.slideNumber}
            </div>
            <h3 className="mt-1 text-lg font-semibold">{current.title}</h3>
            <div className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-slate-300">
              {current.text}
            </div>

            {current.tables.length > 0 && (
              <div className="mt-4 space-y-3 overflow-x-auto">
                {current.tables.map((t) => (
                  <table
                    key={t.tableId}
                    className="w-full border-collapse text-xs"
                  >
                    <thead>
                      <tr>
                        {t.headers.map((h, i) => (
                          <th
                            key={i}
                            className="border border-stone-300 bg-stone-100 px-2 py-1 text-left dark:border-slate-700 dark:bg-slate-800"
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {t.rows.map((r, rIdx) => (
                        <tr key={rIdx}>
                          {r.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              className="border border-stone-200 px-2 py-1 dark:border-slate-800"
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
              </div>
            )}

            {slideComments.length > 0 && (
              <div className="mt-4 space-y-2 border-t border-stone-200 pt-3 dark:border-slate-800">
                <div className="text-[11px] font-semibold uppercase text-stone-500">
                  Anchored Slide Highlights ({slideComments.length})
                </div>
                {slideComments.map((c) => (
                  <button
                    key={c.commentId}
                    type="button"
                    onClick={() => onSelectComment(c.commentId)}
                    className={`block w-full rounded-lg border px-3 py-2 text-left text-xs ${
                      SLIDE_BADGE[c.severity]
                    } ${c.commentId === selectedCommentId ? "ring-2 ring-stone-900 dark:ring-white" : ""}`}
                  >
                    <strong>[{c.severity}]</strong> {c.summary}
                    {c.location?.kind === "slide" && (
                      <div className="mt-0.5 italic opacity-80">
                        &ldquo;{c.location.quoteSelector.exact}&rdquo;
                      </div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-stone-500">No slide content available.</p>
        )}

        {notesOpen && current && (
          <div className="mx-auto max-w-2xl rounded-xl border border-stone-200 bg-amber-50/60 p-4 text-xs dark:border-slate-800 dark:bg-slate-900/70">
            <div className="font-semibold text-stone-700 dark:text-slate-200">
              Speaker Notes (Slide {current.slideNumber})
            </div>
            <p className="mt-1 whitespace-pre-wrap text-stone-600 dark:text-slate-400">
              {current.speakerNotes || "(No speaker notes on this slide.)"}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
