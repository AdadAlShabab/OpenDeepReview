import { useEffect, useMemo, useRef, useState } from "react";
import { verifyMarkdownFidelity } from "@opendeepreview/core/ingest";
import type {
  AnchoredReviewComment,
  CitationVerdict,
  DocumentLocation,
  RagEvidenceCard,
  RevisionTriage,
  RevisionTriageStatus,
  Severity,
} from "@opendeepreview/core/schemas";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  ExternalLink,
  FileCheck2,
  FileCode2,
  FileSpreadsheet,
  GitCompare,
  ListChecks,
  MessageSquare,
  Search,
  Send,
  Sparkles,
  Trees,
} from "lucide-react";
import { Link, useParams } from "react-router-dom";
import {
  db,
  exportEncryptedBackup,
  getRevisionsForReview,
} from "../../db/index.js";
import { useAppContext } from "../../state/app-context.js";
import {
  exportBibtexPatch,
  exportChecklist,
  exportJsonReport,
  exportMarkdownReport,
  exportRebuttalLetter,
  exportStandaloneHtml,
  triggerBrowserDownload,
} from "../../state/exports.js";
import { askDocumentRagQuestion } from "../../state/review-coordinator.js";
import { renderSafeMarkdownWithKatex } from "../../state/sanitize.js";
import { DocumentViewerPane } from "../viewer/DocumentViewerPane.js";

type InspectorTab =
  | "comments"
  | "summary"
  | "markdown-ir"
  | "citations-tables"
  | "scout"
  | "ask-rag"
  | "agent-trace";

const SEVERITY_BADGE: Record<Severity, string> = {
  CRITICAL:
    "bg-rose-100 text-rose-900 border-rose-300 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800",
  MAJOR:
    "bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800",
  MINOR:
    "bg-blue-100 text-blue-900 border-blue-300 dark:bg-blue-950/60 dark:text-blue-200 dark:border-blue-800",
  SUGGESTION:
    "bg-slate-100 text-slate-800 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700",
};

const CITATION_BADGE: Record<CitationVerdict, string> = {
  OK: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200",
  MINOR_MISMATCH:
    "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200",
  MAJOR_MISMATCH:
    "bg-rose-100 text-rose-900 dark:bg-rose-950/60 dark:text-rose-200",
  VERIFIED_BY_SEARCH:
    "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200",
  NOT_FOUND:
    "bg-orange-100 text-orange-900 dark:bg-orange-950/60 dark:text-orange-200",
  HALLUCINATED:
    "bg-rose-200 text-rose-950 dark:bg-rose-950 dark:text-rose-200",
  SKIPPED:
    "bg-stone-100 text-stone-700 dark:bg-slate-800 dark:text-slate-300",
};

function isSafeHttpUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function formatLocationShort(loc?: DocumentLocation): string {
  if (!loc) return "Unanchored";
  if (loc.kind === "pdf") return `Page ${loc.pageNumber}`;
  if (loc.kind === "slide") return `Slide ${loc.slideNumber}`;
  return `Lines ${loc.firstLine}-${loc.lastLine}`;
}

export function ReviewWorkspace() {
  const { id } = useParams<{ id: string }>();
  const {
    documents,
    reviews,
    checkpoints,
    keys,
    embeddingMode,
    proxyUrl,
    setSettingsOpen,
  } = useAppContext();

  const reviewRow = useMemo(
    () => reviews.find((r) => r.reviewId === id),
    [id, reviews],
  );
  const review = reviewRow?.result;

  const docRow = useMemo(
    () => documents.find((d) => d.docId === review?.docId),
    [documents, review?.docId],
  );
  const doc = docRow?.doc;

  const checkpoint = useMemo(
    () => checkpoints.find((c) => c.reviewId === id)?.checkpoint,
    [checkpoints, id],
  );

  const [triages, setTriages] = useState<RevisionTriage[]>([]);
  const [activeTab, setActiveTab] = useState<InspectorTab>("comments");
  const [selectedCommentId, setSelectedCommentId] = useState<string | undefined>();
  const [activePage, setActivePage] = useState(1);
  const [activeSlide, setActiveSlide] = useState(1);

  // Comments filters
  const [severityFilter, setSeverityFilter] = useState<"ALL" | Severity>("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [triageFilter, setTriageFilter] = useState<"ALL" | RevisionTriageStatus>("ALL");
  const [sectionFilter, setSectionFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  // Markdown IR toggles
  const [showFrontmatterMarkers, setShowFrontmatterMarkers] = useState(true);

  // Ask Doc (RAG) state
  const [ragQuestion, setRagQuestion] = useState("");
  const [ragLoading, setRagLoading] = useState(false);
  const [ragAnswer, setRagAnswer] = useState<{
    answerMarkdown: string;
    evidence: RagEvidenceCard[];
  } | null>(null);
  const [ragError, setRagError] = useState<string | null>(null);

  // Export menu & encrypted backup inline modal
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [backupPromptOpen, setBackupPromptOpen] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState("");
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  const commentRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (!id) return;
    void getRevisionsForReview(id).then(setTriages);
  }, [id]);

  // Listen to Dexie revisions if user returns from /plan
  useEffect(() => {
    if (!id) return;
    const onFocus = () => {
      void getRevisionsForReview(id).then(setTriages);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [id]);

  const triageMap = useMemo(
    () => new Map(triages.map((t) => [t.commentId, t])),
    [triages],
  );

  const categories = useMemo(() => {
    if (!review) return [];
    return Array.from(new Set(review.anchoredComments.map((c) => c.category)));
  }, [review]);

  const commentSectionMap = useMemo(() => {
    const map = new Map<string, string>();
    if (!review || !doc) return map;

    for (const c of review.anchoredComments) {
      let sectionName = "General";
      if (c.location?.kind === "text") {
        const firstLine = c.location.firstLine;
        const sec = doc.sections.find(
          (s) => s.mdStartLine <= firstLine && s.mdEndLine >= firstLine,
        );
        if (sec) sectionName = sec.title;
      } else if (c.location?.kind === "pdf") {
        const span = doc.sourceSpanMap.find(
          (sp) =>
            sp.location.kind === "pdf" &&
            sp.location.pageNumber === (c.location as { pageNumber: number }).pageNumber,
        );
        if (span?.sectionPath) sectionName = span.sectionPath;
      }
      map.set(c.commentId, sectionName);
    }
    return map;
  }, [doc, review]);

  const sectionNames = useMemo(
    () => Array.from(new Set(commentSectionMap.values())),
    [commentSectionMap],
  );

  const filteredComments = useMemo(() => {
    if (!review) return [];
    const q = searchQuery.trim().toLowerCase();
    return review.anchoredComments.filter((c) => {
      if (severityFilter !== "ALL" && c.severity !== severityFilter) return false;
      if (categoryFilter !== "ALL" && c.category !== categoryFilter) return false;
      const tStatus = triageMap.get(c.commentId)?.status ?? "UNTRIAGED";
      if (triageFilter !== "ALL" && tStatus !== triageFilter) return false;
      if (
        sectionFilter !== "ALL" &&
        commentSectionMap.get(c.commentId) !== sectionFilter
      ) {
        return false;
      }
      if (q) {
        const haystack = `${c.summary} ${c.bodyMarkdown} ${c.category}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [
    categoryFilter,
    commentSectionMap,
    review,
    searchQuery,
    sectionFilter,
    severityFilter,
    triageFilter,
    triageMap,
  ]);

  const handleSelectCommentFromList = (comment: AnchoredReviewComment) => {
    setSelectedCommentId(comment.commentId);
    if (comment.location?.kind === "pdf") {
      setActivePage(comment.location.pageNumber);
    } else if (comment.location?.kind === "slide") {
      setActiveSlide(comment.location.slideNumber);
    } else if (comment.pageHint) {
      setActivePage(comment.pageHint);
    }
  };

  const handleSelectCommentFromViewer = (commentId: string) => {
    setSelectedCommentId(commentId);
    setActiveTab("comments");
    const targetCard = commentRefs.current.get(commentId);
    if (targetCard && typeof targetCard.scrollIntoView === "function") {
      targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const jumpToLocation = (loc?: DocumentLocation) => {
    if (!loc) return;
    if (loc.kind === "pdf") setActivePage(loc.pageNumber);
    else if (loc.kind === "slide") setActiveSlide(loc.slideNumber);
  };

  const displayedMarkdownIR = useMemo(() => {
    if (!doc) return "";
    if (showFrontmatterMarkers) return doc.markdownIR;
    return doc.markdownIR
      .replace(/^---\n[\s\S]*?\n---\n?/m, "")
      .replace(/^<!--\s*(?:page|slide|src):.*?-->\s*\n?/gm, "")
      .trim();
  }, [doc, showFrontmatterMarkers]);

  const fidelityCheck = useMemo(() => {
    if (!doc) return null;
    return verifyMarkdownFidelity(doc.rawText, doc.markdownIR);
  }, [doc]);

  const summaryHtml = useMemo(
    () => (review ? renderSafeMarkdownWithKatex(review.reviewMarkdown) : ""),
    [review],
  );

  const handleCopyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback(`${label} copied`);
      setTimeout(() => setCopyFeedback(null), 2000);
    } catch {
      setCopyFeedback("Clipboard unavailable");
    }
  };

  const handleAskRag = async () => {
    if (!doc || !ragQuestion.trim()) return;
    setRagError(null);
    if (keys.filter((k) => k.enabled).length === 0) {
      setRagError("Configure an enabled API key first to query Ask Doc (RAG).");
      setSettingsOpen(true);
      return;
    }
    setRagLoading(true);
    try {
      const res = await askDocumentRagQuestion({
        doc,
        question: ragQuestion.trim(),
        keys,
        embeddingMode,
        proxyBaseUrl: proxyUrl,
      });
      setRagAnswer(res);
    } catch (err) {
      setRagError(err instanceof Error ? err.message : String(err));
    } finally {
      setRagLoading(false);
    }
  };

  if (!review || !doc) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12 text-center">
        <h1 className="text-xl font-semibold">Review not found locally</h1>
        <p className="mt-2 text-sm text-stone-600 dark:text-slate-400">
          This review ID ({id}) is not in your browser IndexedDB. Return home to upload a document or restore an encrypted <code>.odr-backup.json</code>.
        </p>
        <Link
          to="/"
          className="mt-4 inline-flex items-center rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white dark:bg-amber-500 dark:text-slate-950"
        >
          Back to Workspace Home
        </Link>
      </main>
    );
  }

  return (
    <main className="mx-auto flex h-[calc(100vh-58px)] max-w-[1600px] flex-col gap-3 px-4 py-3 sm:px-6">
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-xs shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-sm">{doc.title}</span>
          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium dark:bg-slate-800">
            {review.topology}
          </span>
          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium dark:bg-slate-800">
            {review.contextModeUsed}
          </span>
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200">
            {review.anchoredComments.length} Comments
          </span>
          {copyFeedback && (
            <span className="text-emerald-700 dark:text-emerald-300 font-medium">
              {copyFeedback}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={`/review/${review.reviewId}/plan`}
            className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700"
          >
            <ListChecks className="h-3.5 w-3.5" />
            Revision Planner
          </Link>
          <Link
            to={`/review/${review.reviewId}/diff`}
            className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700"
          >
            <GitCompare className="h-3.5 w-3.5" />
            Re-Review Diff (v2)
          </Link>

          {/* 7-Format Export Dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setExportMenuOpen((v) => !v)}
              data-testid="export-menu-btn"
              className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 font-semibold text-white hover:bg-stone-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              <Download className="h-3.5 w-3.5" />
              Export (7 Formats)
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 z-40 mt-1.5 w-60 rounded-xl border border-stone-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    triggerBrowserDownload(
                      `${doc.docId}-review.md`,
                      exportMarkdownReport(review, doc),
                      "text/markdown",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  Markdown Report (.md)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    triggerBrowserDownload(
                      `${doc.docId}-review.json`,
                      exportJsonReport(review),
                      "application/json",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  JSON Report (.json)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    triggerBrowserDownload(
                      `${doc.docId}-citations.bib`,
                      exportBibtexPatch(review),
                      "application/x-bibtex",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  Clean BibTeX Patch (.bib)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const { csv } = exportChecklist(review, triages);
                    triggerBrowserDownload(
                      `${doc.docId}-checklist.csv`,
                      csv,
                      "text/csv",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  Revision Checklist (.csv)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const { markdown } = exportChecklist(review, triages);
                    triggerBrowserDownload(
                      `${doc.docId}-checklist.md`,
                      markdown,
                      "text/markdown",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <ClipboardCheck className="h-3.5 w-3.5" />
                  Revision Checklist (.md)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const md = await exportRebuttalLetter(
                      doc.title,
                      review,
                      triages,
                    );
                    triggerBrowserDownload(
                      `${doc.docId}-rebuttal.md`,
                      md,
                      "text/markdown",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  Rebuttal Letter (.md)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    triggerBrowserDownload(
                      `${doc.docId}-report.html`,
                      exportStandaloneHtml(review, doc, triages),
                      "text/html",
                    );
                    setExportMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  Standalone HTML (.html)
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    setBackupPromptOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left hover:bg-stone-100 dark:hover:bg-slate-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  Encrypted Backup (.odr-backup.json)
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {backupPromptOpen && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-300 bg-amber-50 px-4 py-2 text-xs dark:border-slate-700 dark:bg-slate-800">
          <span>Enter passphrase to encrypt portable <code>.odr-backup.json</code>:</span>
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={backupPassphrase}
              onChange={(e) => setBackupPassphrase(e.target.value)}
              placeholder="Passphrase..."
              className="rounded border border-stone-300 bg-white px-2.5 py-1 dark:border-slate-600 dark:bg-slate-900"
            />
            <button
              type="button"
              onClick={async () => {
                if (!backupPassphrase.trim()) return;
                const env = await exportEncryptedBackup(backupPassphrase, {
                  targetDb: db,
                });
                triggerBrowserDownload(
                  `${doc.docId}.odr-backup.json`,
                  JSON.stringify(env, null, 2),
                  "application/json",
                );
                setBackupPromptOpen(false);
                setBackupPassphrase("");
              }}
              className="rounded bg-stone-900 px-3 py-1 font-semibold text-white dark:bg-amber-500 dark:text-slate-950"
            >
              Download
            </button>
            <button
              type="button"
              onClick={() => setBackupPromptOpen(false)}
              className="rounded border border-stone-300 px-2 py-1 dark:border-slate-600"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Split-Pane Main Area */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left Pane: Document Viewer (6 cols) */}
        <section className="min-h-[420px] lg:col-span-6 lg:min-h-0">
          <DocumentViewerPane
            doc={doc}
            blob={docRow?.blob}
            comments={review.anchoredComments}
            selectedCommentId={selectedCommentId}
            activePage={activePage}
            activeSlide={activeSlide}
            onPageChange={setActivePage}
            onSlideChange={setActiveSlide}
            onSelectComment={handleSelectCommentFromViewer}
          />
        </section>

        {/* Right Pane: 7-Tab Inspector (6 cols) */}
        <section className="flex min-h-[420px] flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-xs lg:col-span-6 lg:min-h-0 dark:border-slate-800 dark:bg-slate-900">
          {/* 7 Tabs Header */}
          <div
            role="tablist"
            aria-label="Review inspector tabs"
            className="flex flex-wrap gap-1 border-b border-stone-200 bg-stone-50 px-3 py-2 text-xs font-medium dark:border-slate-800 dark:bg-slate-900"
          >
            {(
              [
                ["comments", `Comments (${review.anchoredComments.length})`],
                ["summary", "Summary Report"],
                ["markdown-ir", "Markdown IR"],
                [
                  "citations-tables",
                  `Citations & Tables (${review.citationReports.length + review.tableAudits.length})`,
                ],
                ["scout", `Scout (${review.scoutFindings.length})`],
                ["ask-rag", "Ask Doc (RAG)"],
                ["agent-trace", "Agent Trace & RLM"],
              ] as Array<[InspectorTab, string]>
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={activeTab === tabId}
                onClick={() => setActiveTab(tabId)}
                className={`rounded-lg px-2.5 py-1.5 transition ${
                  activeTab === tabId
                    ? "bg-white text-stone-900 shadow-xs ring-1 ring-stone-200 dark:bg-slate-800 dark:text-white dark:ring-slate-700"
                    : "text-stone-600 hover:text-stone-900 dark:text-slate-400 dark:hover:text-slate-100"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {/* TAB 1: Comments */}
            {activeTab === "comments" && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-2 rounded-xl border border-stone-200 bg-stone-50/70 p-3 text-xs sm:grid-cols-2 lg:grid-cols-5 dark:border-slate-800 dark:bg-slate-800/40">
                  <div className="relative lg:col-span-2">
                    <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-stone-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search comments..."
                      aria-label="Search comments"
                      className="w-full rounded-lg border border-stone-300 bg-white pl-8 pr-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                    />
                  </div>
                  <select
                    aria-label="Filter by severity"
                    value={severityFilter}
                    onChange={(e) =>
                      setSeverityFilter(e.target.value as "ALL" | Severity)
                    }
                    className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                  >
                    <option value="ALL">All Severities</option>
                    <option value="CRITICAL">Critical</option>
                    <option value="MAJOR">Major</option>
                    <option value="MINOR">Minor</option>
                    <option value="SUGGESTION">Suggestion</option>
                  </select>
                  <select
                    aria-label="Filter by category"
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                  >
                    <option value="ALL">All Categories</option>
                    {categories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Filter by triage status"
                    value={triageFilter}
                    onChange={(e) =>
                      setTriageFilter(
                        e.target.value as "ALL" | RevisionTriageStatus,
                      )
                    }
                    className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                  >
                    <option value="ALL">All Triage</option>
                    <option value="UNTRIAGED">Untriaged</option>
                    <option value="AGREE">Agree</option>
                    <option value="DISCUSS">Discuss</option>
                    <option value="CLARIFY">Clarify</option>
                    <option value="FIXED">Fixed</option>
                    <option value="WONT_FIX">Won&apos;t Fix</option>
                  </select>
                  {sectionNames.length > 1 && (
                    <select
                      aria-label="Filter by section"
                      value={sectionFilter}
                      onChange={(e) => setSectionFilter(e.target.value)}
                      className="sm:col-span-2 lg:col-span-5 rounded-lg border border-stone-300 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900"
                    >
                      <option value="ALL">All Sections</option>
                      {sectionNames.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {filteredComments.length === 0 ? (
                  <p className="text-xs text-stone-500">
                    No comments match the active filters.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {filteredComments.map((comment) => {
                      const isSelected = comment.commentId === selectedCommentId;
                      const triage = triageMap.get(comment.commentId);
                      const bodyHtml = renderSafeMarkdownWithKatex(
                        comment.bodyMarkdown,
                      );
                      return (
                        <div
                          key={comment.commentId}
                          ref={(el) => {
                            if (el) commentRefs.current.set(comment.commentId, el);
                            else commentRefs.current.delete(comment.commentId);
                          }}
                          data-testid={`comment-card-${comment.commentId}`}
                          data-selected={isSelected ? "true" : "false"}
                          onClick={() => handleSelectCommentFromList(comment)}
                          className={`cursor-pointer rounded-xl border p-4 transition ${
                            isSelected
                              ? "border-stone-900 bg-amber-50/40 ring-1 ring-stone-900 dark:border-amber-400 dark:bg-amber-950/20 dark:ring-amber-400"
                              : "border-stone-200 hover:border-stone-300 dark:border-slate-800 dark:hover:border-slate-700"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${SEVERITY_BADGE[comment.severity]}`}
                              >
                                {comment.severity}
                              </span>
                              <span className="rounded bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-700 dark:bg-slate-800 dark:text-slate-300">
                                {comment.category}
                              </span>
                              <span className="rounded bg-stone-100 px-2 py-0.5 text-[10px] text-stone-600 dark:bg-slate-800 dark:text-slate-400">
                                {formatLocationShort(comment.location)} ({comment.anchorStatus})
                              </span>
                            </div>
                            {triage && (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200">
                                {triage.status}
                              </span>
                            )}
                          </div>

                          <h3 className="mt-2 text-sm font-semibold">
                            {comment.summary}
                          </h3>

                          {comment.quoteHint?.exact && (
                            <blockquote className="mt-1.5 border-l-2 border-stone-300 pl-2.5 text-xs italic text-stone-600 dark:border-slate-700 dark:text-slate-400">
                              &ldquo;{comment.quoteHint.exact}&rdquo;
                            </blockquote>
                          )}

                          <div
                            className="odr-prose mt-2 text-xs text-stone-700 dark:text-slate-300"
                            dangerouslySetInnerHTML={{ __html: bodyHtml }}
                          />

                          {comment.suggestedEdit && (
                            <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/60 p-2.5 text-xs dark:border-emerald-900/60 dark:bg-emerald-950/20">
                              <div className="font-semibold text-emerald-900 dark:text-emerald-300">
                                Suggested Edit
                              </div>
                              <p className="mt-1 whitespace-pre-wrap text-stone-700 dark:text-slate-300">
                                {comment.suggestedEdit}
                              </p>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: Summary Report (Markdown + KaTeX via DOMPurify) */}
            {activeTab === "summary" && (
              <div className="space-y-3">
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText("Summary Report", review.reviewMarkdown)
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:hover:bg-slate-800"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Copy Markdown
                  </button>
                </div>
                <article
                  data-testid="summary-report-html"
                  className="odr-prose"
                  dangerouslySetInnerHTML={{ __html: summaryHtml }}
                />
              </div>
            )}

            {/* TAB 3: Markdown IR */}
            {activeTab === "markdown-ir" && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 bg-stone-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/40">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold ${
                        fidelityCheck?.passed
                          ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
                          : "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200"
                      }`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Fidelity: {fidelityCheck ? `${(fidelityCheck.score * 100).toFixed(1)}%` : "N/A"}
                    </span>
                    <span className="text-stone-600 dark:text-slate-400">
                      {doc.sections.length} sections · {doc.tables.length} tables · {doc.lineCount} lines
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={showFrontmatterMarkers}
                        onChange={(e) => setShowFrontmatterMarkers(e.target.checked)}
                      />
                      Show frontmatter &amp; anchor markers
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        triggerBrowserDownload(
                          `${doc.docId}.ir.md`,
                          displayedMarkdownIR,
                          "text/markdown",
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1 font-medium dark:border-slate-700 dark:bg-slate-900"
                    >
                      <Download className="h-3.5 w-3.5" />
                      .md
                    </button>
                  </div>
                </div>
                <pre className="max-h-[65vh] overflow-auto rounded-xl border border-stone-200 bg-stone-50 p-4 font-mono text-xs leading-relaxed dark:border-slate-800 dark:bg-slate-950">
                  {displayedMarkdownIR}
                </pre>
              </div>
            )}

            {/* TAB 4: Citations & Tables Audit */}
            {activeTab === "citations-tables" && (
              <div className="space-y-6">
                <div>
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold">
                      Citation Audit ({review.citationReports.length})
                    </h3>
                    {review.citationReports.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          triggerBrowserDownload(
                            `${doc.docId}-verified.bib`,
                            exportBibtexPatch(review),
                            "application/x-bibtex",
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:hover:bg-slate-800"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download .bib Patch
                      </button>
                    )}
                  </div>
                  {review.citationReports.length === 0 ? (
                    <p className="mt-2 text-xs text-stone-500">
                      No bibliography references detected in this document.
                    </p>
                  ) : (
                    <div className="mt-2 space-y-2.5">
                      {review.citationReports.map((cr) => (
                        <div
                          key={cr.refNum}
                          className="rounded-xl border border-stone-200 p-3 text-xs dark:border-slate-800"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold">
                              [{cr.refNum}] {cr.citationKey ?? cr.entryType}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${CITATION_BADGE[cr.finalVerdict]}`}
                            >
                              {cr.finalVerdict}
                            </span>
                          </div>
                          <p className="mt-1 text-stone-600 dark:text-slate-400">
                            {cr.rawReference}
                          </p>
                          {cr.fieldComparisons.length > 0 && (
                            <div className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
                              {cr.fieldComparisons.map((fc, idx) => (
                                <div
                                  key={idx}
                                  className="rounded bg-stone-50 px-2 py-1 text-[11px] dark:bg-slate-800/60"
                                >
                                  <strong>{fc.field}:</strong>{" "}
                                  {fc.matches ? "Match" : "Mismatch"}{" "}
                                  {fc.retrieved ? `(${fc.retrieved})` : ""}
                                </div>
                              ))}
                            </div>
                          )}
                          {cr.retrievedBibtex && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyText("BibTeX", cr.retrievedBibtex ?? "")
                              }
                              className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 hover:underline dark:text-sky-300"
                            >
                              <Copy className="h-3 w-3" />
                              Copy Retrieved BibTeX
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h3 className="text-sm font-semibold">
                    Deterministic Table &amp; Arithmetic Audit ({review.tableAudits.length})
                  </h3>
                  {review.tableAudits.length === 0 ? (
                    <p className="mt-2 text-xs text-stone-500">
                      Zero table arithmetic or prose-vs-table discrepancies detected.
                    </p>
                  ) : (
                    <div className="mt-2 space-y-2">
                      {review.tableAudits.map((ta) => (
                        <div
                          key={ta.findingId}
                          onClick={() => jumpToLocation(ta.location)}
                          className="cursor-pointer rounded-xl border border-rose-200 bg-rose-50/50 p-3 text-xs dark:border-rose-900 dark:bg-rose-950/20"
                        >
                          <div className="flex items-center justify-between font-semibold text-rose-900 dark:text-rose-200">
                            <span>
                              {ta.kind} ({ta.tableId})
                            </span>
                            <span>Line {ta.mdLine}</span>
                          </div>
                          <p className="mt-1 text-stone-700 dark:text-slate-300">
                            {ta.summary}
                          </p>
                          <div className="mt-1 text-[11px] text-stone-500">
                            Expected: <code>{ta.expectedValue}</code> · Actual:{" "}
                            <code>{ta.actualValue}</code>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 5: Scout */}
            {activeTab === "scout" && (
              <div className="space-y-3">
                <h3 className="text-sm font-semibold">
                  ScholarPeer &amp; Corporate Risk Scout ({review.scoutFindings.length})
                </h3>
                {review.scoutFindings.length === 0 ? (
                  <p className="text-xs text-stone-500">
                    No scout findings recorded for this review preset.
                  </p>
                ) : (
                  review.scoutFindings.map((sf) => (
                    <div
                      key={sf.findingId}
                      className="rounded-xl border border-stone-200 p-3.5 text-xs dark:border-slate-800"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="rounded bg-stone-100 px-2 py-0.5 text-[10px] font-semibold dark:bg-slate-800">
                          {sf.kind}
                        </span>
                        <span className="text-[11px] font-medium text-stone-500">
                          Verified via {sf.verifiedSource}
                        </span>
                      </div>
                      <h4 className="mt-1.5 text-sm font-semibold">{sf.title}</h4>
                      <p className="mt-1 text-stone-700 dark:text-slate-300">
                        {sf.summary}
                      </p>
                      <p className="mt-1 text-[11px] text-stone-500 dark:text-slate-400">
                        {sf.relevanceNote}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-3 text-[11px]">
                        {sf.doi && (
                          <a
                            href={`https://doi.org/${encodeURIComponent(sf.doi)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-sky-700 hover:underline dark:text-sky-300"
                          >
                            DOI: {sf.doi}
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        {sf.arxivId && (
                          <a
                            href={`https://arxiv.org/abs/${encodeURIComponent(sf.arxivId)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-sky-700 hover:underline dark:text-sky-300"
                          >
                            arXiv: {sf.arxivId}
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        {isSafeHttpUrl(sf.url) && (
                          <a
                            href={sf.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-sky-700 hover:underline dark:text-sky-300"
                          >
                            Source Link
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* TAB 6: Ask Doc (RAG) */}
            {activeTab === "ask-rag" && (
              <div className="space-y-4">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={ragQuestion}
                    onChange={(e) => setRagQuestion(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleAskRag();
                    }}
                    placeholder="Ask a grounded question about this document..."
                    aria-label="Ask document question"
                    className="flex-1 rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-800"
                  />
                  <button
                    type="button"
                    onClick={() => void handleAskRag()}
                    disabled={ragLoading || !ragQuestion.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-3.5 py-2 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-500 dark:text-slate-950"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {ragLoading ? "Searching..." : "Ask"}
                  </button>
                </div>

                {ragError && (
                  <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200">
                    {ragError}
                  </div>
                )}

                {ragAnswer && (
                  <div className="space-y-4">
                    <div
                      className="odr-prose rounded-xl border border-stone-200 bg-stone-50/70 p-4 text-xs dark:border-slate-800 dark:bg-slate-800/40"
                      dangerouslySetInnerHTML={{
                        __html: renderSafeMarkdownWithKatex(ragAnswer.answerMarkdown),
                      }}
                    />
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold uppercase text-stone-500">
                        Cited Evidence Hits ({ragAnswer.evidence.length})
                      </h4>
                      {ragAnswer.evidence.map((ev, idx) => (
                        <button
                          key={ev.chunkId}
                          type="button"
                          onClick={() => jumpToLocation(ev.location)}
                          className="block w-full rounded-xl border border-stone-200 p-3 text-left text-xs hover:bg-stone-50 dark:border-slate-800 dark:hover:bg-slate-800/50"
                        >
                          <div className="flex items-center justify-between font-semibold">
                            <span>
                              [Evidence {idx + 1}] {ev.sectionPath}
                            </span>
                            <span className="text-[11px] text-stone-500">
                              {formatLocationShort(ev.location)} · Lines {ev.mdStartLine}-{ev.mdEndLine}
                              {ev.expandedViaCrossRef ? " · Cross-Ref" : ""}
                            </span>
                          </div>
                          <p className="mt-1 line-clamp-3 text-stone-600 dark:text-slate-400">
                            {ev.excerpt}
                          </p>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 7: Agent Trace & RLM Call Tree */}
            {activeTab === "agent-trace" && (
              <div className="space-y-5 text-xs">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-xl bg-stone-50 p-3 dark:bg-slate-800/60">
                    <div className="text-stone-500">LLM Calls</div>
                    <div className="mt-0.5 text-sm font-semibold">
                      {review.telemetry.callsCount}
                    </div>
                  </div>
                  <div className="rounded-xl bg-stone-50 p-3 dark:bg-slate-800/60">
                    <div className="text-stone-500">Tokens In / Out</div>
                    <div className="mt-0.5 text-sm font-semibold">
                      {review.telemetry.totalInputTokens.toLocaleString()} /{" "}
                      {review.telemetry.totalOutputTokens.toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-xl bg-stone-50 p-3 dark:bg-slate-800/60">
                    <div className="text-stone-500">Failovers</div>
                    <div className="mt-0.5 text-sm font-semibold">
                      {review.telemetry.failoverEvents.length}
                    </div>
                  </div>
                  <div className="rounded-xl bg-stone-50 p-3 dark:bg-slate-800/60">
                    <div className="text-stone-500">Skeptic Dropped</div>
                    <div className="mt-0.5 text-sm font-semibold">
                      {review.telemetry.skepticDroppedCount}
                    </div>
                  </div>
                </div>

                {/* Node Traces */}
                <div>
                  <h4 className="mb-2 flex items-center gap-1.5 font-semibold">
                    <Bot className="h-4 w-4" />
                    Pipeline DAG Execution Trace
                  </h4>
                  <div className="overflow-x-auto rounded-xl border border-stone-200 dark:border-slate-800">
                    <table className="w-full text-left">
                      <thead className="bg-stone-50 dark:bg-slate-800">
                        <tr>
                          <th className="px-2.5 py-2">Node</th>
                          <th className="px-2.5 py-2">Stage</th>
                          <th className="px-2.5 py-2">Model</th>
                          <th className="px-2.5 py-2">Tokens</th>
                          <th className="px-2.5 py-2">Latency</th>
                          <th className="px-2.5 py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {review.telemetry.nodeTraces.map((nt, idx) => (
                          <tr
                            key={`${nt.nodeId}_${idx}`}
                            className="border-t border-stone-200 dark:border-slate-800"
                          >
                            <td className="px-2.5 py-1.5 font-mono">{nt.nodeId}</td>
                            <td className="px-2.5 py-1.5">{nt.stage}</td>
                            <td className="px-2.5 py-1.5">
                              {nt.provider}/{nt.model}
                            </td>
                            <td className="px-2.5 py-1.5">
                              {nt.tokensIn}+{nt.tokensOut}
                            </td>
                            <td className="px-2.5 py-1.5">{nt.latencyMs}ms</td>
                            <td className="px-2.5 py-1.5">{nt.status}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Failover Events */}
                {review.telemetry.failoverEvents.length > 0 && (
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                      <AlertTriangle className="h-4 w-4" />
                      Key-Pool Failover Events
                    </h4>
                    <div className="space-y-1.5">
                      {review.telemetry.failoverEvents.map((fe, idx) => (
                        <div
                          key={idx}
                          className="rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-1.5 dark:border-amber-900 dark:bg-amber-950/20"
                        >
                          {fe.reason}: {fe.fromKeyId} → {fe.toKeyId ?? "none"} (role:{" "}
                          {fe.role})
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Skeptic Dropped */}
                {checkpoint && checkpoint.skepticDropped.length > 0 && (
                  <div>
                    <h4 className="mb-2 font-semibold">
                      Skeptic-Refuted False Positives ({checkpoint.skepticDropped.length})
                    </h4>
                    <div className="space-y-1.5">
                      {checkpoint.skepticDropped.map((sd, idx) => (
                        <div
                          key={idx}
                          className="rounded-lg border border-stone-200 bg-stone-50 p-2.5 dark:border-slate-800 dark:bg-slate-800/40"
                        >
                          <div className="font-semibold">{sd.comment.summary}</div>
                          <div className="mt-0.5 text-stone-600 dark:text-slate-400">
                            Refutation: {sd.refutationReason}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* RLM Call Tree & Scratchpad */}
                {checkpoint?.rlmState && (
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-semibold">
                      <Trees className="h-4 w-4" />
                      RLM Recursive Call Tree ({checkpoint.rlmState.trace.length} steps,{" "}
                      {checkpoint.rlmState.subCallsUsed}/{checkpoint.rlmState.maxSubCalls} sub-calls)
                    </h4>
                    <div className="space-y-1.5">
                      {checkpoint.rlmState.trace.map((step) => (
                        <div
                          key={step.stepIndex}
                          style={{ marginLeft: `${step.depth * 16}px` }}
                          className="rounded-lg border border-stone-200 p-2.5 dark:border-slate-800"
                        >
                          <div className="flex items-center justify-between font-semibold">
                            <span>
                              Step #{step.stepIndex + 1} · {step.action.tool}
                            </span>
                            <span className="text-[11px] text-stone-500">
                              depth={step.depth} · {step.latencyMs}ms
                            </span>
                          </div>
                          <p className="mt-1 text-stone-600 dark:text-slate-400">
                            {step.resultSummary}
                          </p>
                          {step.blockedReason && (
                            <span className="mt-1 inline-block rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800 dark:bg-rose-950/60 dark:text-rose-200">
                              {step.blockedReason}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
