import { useEffect, useMemo, useRef, useState } from "react";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type {
  AnchoredReviewComment,
  NormalizedDocument,
  PdfLocation,
  Severity,
} from "@opendeepreview/core/schemas";
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from "lucide-react";

const ZOOM_LEVELS = [0.75, 1, 1.25, 1.5, 2] as const;

const SEVERITY_BOX_CLASSES: Record<Severity, string> = {
  CRITICAL: "border-rose-500 bg-rose-500/25 hover:bg-rose-500/35",
  MAJOR: "border-amber-500 bg-amber-500/25 hover:bg-amber-500/35",
  MINOR: "border-blue-500 bg-blue-500/25 hover:bg-blue-500/35",
  SUGGESTION: "border-slate-500 bg-slate-500/20 hover:bg-slate-500/30",
};

export interface PdfDocumentViewerProps {
  doc: NormalizedDocument;
  blob?: Blob;
  comments: AnchoredReviewComment[];
  selectedCommentId?: string;
  activePage: number;
  onPageChange: (page: number) => void;
  onSelectComment: (commentId: string) => void;
}

export function PdfDocumentViewer({
  doc,
  blob,
  comments,
  selectedCommentId,
  activePage,
  onPageChange,
  onSelectComment,
}: PdfDocumentViewerProps) {
  const [zoom, setZoom] = useState<number>(1);
  const [numPages, setNumPages] = useState<number>(
    doc.pageCount ?? doc.pageTexts?.length ?? 1,
  );
  const [canvasReady, setCanvasReady] = useState(false);
  const [pdfRenderError, setPdfRenderError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pdfDocRef = useRef<import("pdfjs-dist").PDFDocumentProxy | null>(null);

  // Load PDF binary via pdfjs-dist when blob is present
  useEffect(() => {
    let cancelled = false;
    setCanvasReady(false);
    setPdfRenderError(null);

    if (!blob) {
      pdfDocRef.current = null;
      return;
    }

    const loadPdf = async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const ab = await blob.arrayBuffer();
        const loadingTask = pdfjs.getDocument({
          data: new Uint8Array(ab),
          verbosity: 0,
        });
        const pdfProxy = await loadingTask.promise;
        if (cancelled) {
          await pdfProxy.destroy();
          return;
        }
        pdfDocRef.current = pdfProxy;
        setNumPages(pdfProxy.numPages);
        setCanvasReady(true);
      } catch (err) {
        if (!cancelled) {
          setPdfRenderError(
            err instanceof Error ? err.message : "Could not render PDF canvas.",
          );
          setCanvasReady(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      const existing = pdfDocRef.current;
      pdfDocRef.current = null;
      if (existing) {
        void existing.destroy();
      }
    };
  }, [blob]);

  // Render active page + TextLayer at current zoom
  useEffect(() => {
    const pdfProxy = pdfDocRef.current;
    const canvas = canvasRef.current;
    const textLayerDiv = textLayerRef.current;
    if (!canvasReady || !pdfProxy || !canvas) return;

    let cancelled = false;
    let renderTask: import("pdfjs-dist").RenderTask | null = null;

    const renderPage = async () => {
      try {
        const clampedPage = Math.max(1, Math.min(pdfProxy.numPages, activePage));
        const page = await pdfProxy.getPage(clampedPage);
        if (cancelled) return;

        const viewport = page.getViewport({ scale: zoom * 1.25 });
        const outputScale = window.devicePixelRatio || 1;
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        setPageSize({
          width: Math.floor(viewport.width),
          height: Math.floor(viewport.height),
        });

        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const transform =
          outputScale !== 1
            ? [outputScale, 0, 0, outputScale, 0, 0]
            : undefined;

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
          ...(transform ? { transform } : {}),
        });
        await renderTask.promise;

        if (textLayerDiv && !cancelled) {
          textLayerDiv.innerHTML = "";
          textLayerDiv.style.width = `${Math.floor(viewport.width)}px`;
          textLayerDiv.style.height = `${Math.floor(viewport.height)}px`;
          const pdfjs = await import("pdfjs-dist");
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const layer = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textLayerDiv,
            viewport,
          });
          await layer.render();
        }
      } catch {
        // Ignore cancelled render tasks
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [activePage, canvasReady, zoom]);

  const pageHighlights = useMemo(() => {
    const boxes: Array<{
      comment: AnchoredReviewComment;
      location: PdfLocation;
      boxIndex: number;
    }> = [];
    for (const c of comments) {
      if (c.location?.kind === "pdf" && c.location.pageNumber === activePage) {
        c.location.boundingBoxes.forEach((_b, boxIndex) => {
          boxes.push({ comment: c, location: c.location as PdfLocation, boxIndex });
        });
      }
    }
    return boxes;
  }, [activePage, comments]);

  const activePageText = useMemo(
    () => doc.pageTexts?.find((p) => p.pageNumber === activePage),
    [activePage, doc.pageTexts],
  );

  const displayWidth = canvasReady ? pageSize.width : Math.round(612 * zoom);
  const displayHeight = canvasReady ? pageSize.height : Math.round(792 * zoom);

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, activePage - 1))}
            disabled={activePage <= 1}
            aria-label="Previous page"
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="px-1.5 font-medium" data-testid="pdf-page-indicator">
            Page {activePage} / {numPages}
          </span>
          <button
            type="button"
            onClick={() => onPageChange(Math.min(numPages, activePage + 1))}
            disabled={activePage >= numPages}
            aria-label="Next page"
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => {
              const idx = ZOOM_LEVELS.indexOf(zoom as (typeof ZOOM_LEVELS)[number]);
              if (idx > 0) setZoom(ZOOM_LEVELS[idx - 1]);
            }}
            disabled={zoom <= ZOOM_LEVELS[0]}
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <select
            aria-label="Zoom level"
            data-testid="pdf-zoom-select"
            value={String(zoom)}
            onChange={(e) => setZoom(Number(e.target.value))}
            className="rounded border border-stone-300 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
          >
            {ZOOM_LEVELS.map((z) => (
              <option key={z} value={String(z)}>
                {Math.round(z * 100)}%
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => {
              const idx = ZOOM_LEVELS.indexOf(zoom as (typeof ZOOM_LEVELS)[number]);
              if (idx >= 0 && idx < ZOOM_LEVELS.length - 1) {
                setZoom(ZOOM_LEVELS[idx + 1]);
              }
            }}
            disabled={zoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
            className="rounded border border-stone-300 bg-white p-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Page Canvas + TextLayer + NormalizedBoundingBox Overlay */}
      <div className="flex-1 overflow-auto bg-stone-200/70 p-4 dark:bg-slate-950">
        {pdfRenderError && (
          <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            Canvas preview unavailable ({pdfRenderError}); showing extracted page text &amp; highlight overlay.
          </div>
        )}

        <div
          className="relative mx-auto bg-white shadow-md dark:bg-slate-900"
          data-testid="pdf-page-stage"
          style={{
            width: `${displayWidth}px`,
            height: `${displayHeight}px`,
          }}
        >
          {canvasReady ? (
            <>
              <canvas ref={canvasRef} className="block" />
              <div ref={textLayerRef} className="odr-pdf-text-layer" />
            </>
          ) : (
            <div className="h-full w-full overflow-hidden p-6 font-serif text-xs leading-relaxed text-stone-700 dark:text-slate-300">
              {activePageText ? (
                activePageText.items.length > 0 ? (
                  activePageText.items.map((item, idx) => (
                    <span
                      key={idx}
                      style={{
                        position: "absolute",
                        left: `${item.bbox.left * 100}%`,
                        top: `${item.bbox.top * 100}%`,
                        fontSize: `${Math.max(9, Math.round(11 * zoom))}px`,
                      }}
                    >
                      {item.str}
                    </span>
                  ))
                ) : (
                  <pre className="whitespace-pre-wrap font-sans text-xs">
                    {activePageText.text}
                  </pre>
                )
              ) : (
                <p className="text-stone-400">Page {activePage}</p>
              )}
            </div>
          )}

          {/* NormalizedBoundingBox Overlay */}
          <div
            className="pointer-events-none absolute inset-0 z-10"
            data-testid="pdf-bbox-overlay"
          >
            {pageHighlights.map(({ comment, location, boxIndex }) => {
              const box = location.boundingBoxes[boxIndex];
              const isSelected = comment.commentId === selectedCommentId;
              return (
                <button
                  key={`${comment.commentId}_${boxIndex}`}
                  type="button"
                  onClick={() => onSelectComment(comment.commentId)}
                  data-testid={`pdf-highlight-${comment.commentId}`}
                  data-selected={isSelected ? "true" : "false"}
                  aria-label={`Highlight: ${comment.summary}`}
                  title={`[${comment.severity}] ${comment.summary}`}
                  style={{
                    left: `${box.left * 100}%`,
                    top: `${box.top * 100}%`,
                    width: `${Math.max(1.5, (box.right - box.left) * 100)}%`,
                    height: `${Math.max(1.5, (box.bottom - box.top) * 100)}%`,
                  }}
                  className={`pointer-events-auto absolute rounded-xs border-2 transition ${
                    SEVERITY_BOX_CLASSES[comment.severity]
                  } ${isSelected ? "odr-highlight-active ring-2 ring-stone-900 dark:ring-white" : ""}`}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
