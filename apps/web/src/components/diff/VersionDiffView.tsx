import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import type {
  NormalizedDocument,
  RevisionTriage,
  VersionDiffItem,
  VersionDiffStatus,
} from "@opendeepreview/core/schemas";
import type { RunVersionDiffResult } from "@opendeepreview/core/diff";
import {
  ArrowLeft,
  Download,
  GitCompare,
  Play,
  UploadCloud,
} from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { db, getRevisionsForReview, saveDocumentRecord } from "../../db/index.js";
import { useAppContext } from "../../state/app-context.js";
import {
  exportVersionDiffMarkdown,
  triggerBrowserDownload,
} from "../../state/exports.js";
import { executeVersionDiff } from "../../state/review-coordinator.js";

const DIFF_BADGE: Record<VersionDiffStatus, string> = {
  RESOLVED:
    "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200",
  PARTIALLY_RESOLVED:
    "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200",
  UNRESOLVED:
    "bg-rose-100 text-rose-900 dark:bg-rose-950/60 dark:text-rose-200",
  REGRESSED:
    "bg-rose-200 text-rose-950 dark:bg-rose-950 dark:text-rose-200",
  NEW_ISSUE:
    "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200",
};

export function VersionDiffView() {
  const { id } = useParams<{ id: string }>();
  const {
    documents,
    reviews,
    keys,
    proxyUrl,
    customRubrics,
    ingestAndSaveFiles,
    setSettingsOpen,
  } = useAppContext();

  const v1Review = useMemo(
    () => reviews.find((r) => r.reviewId === id)?.result,
    [id, reviews],
  );
  const v1Doc = useMemo(
    () => documents.find((d) => d.docId === v1Review?.docId)?.doc,
    [documents, v1Review?.docId],
  );

  const [v2Doc, setV2Doc] = useState<NormalizedDocument | null>(null);
  const [deltaReview, setDeltaReview] = useState(true);
  const [triages, setTriages] = useState<RevisionTriage[]>([]);
  const [diffResult, setDiffResult] = useState<RunVersionDiffResult | null>(null);
  const [savedItems, setSavedItems] = useState<VersionDiffItem[]>([]);
  const [statusFilter, setStatusFilter] = useState<"ALL" | VersionDiffStatus>("ALL");
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    void getRevisionsForReview(id).then(setTriages);
    void db.diffs
      .where("v1ReviewId")
      .equals(id)
      .toArray()
      .then((rows) => {
        if (rows[0]?.items) setSavedItems(rows[0].items);
      });
  }, [id]);

  const handleV2FileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !v1Doc) return;
    setErrorMsg(null);
    try {
      const parsed = await ingestAndSaveFiles([
        {
          data: await file.arrayBuffer(),
          fileName: file.name,
          mimeType: file.type || undefined,
          blob: file,
        },
      ]);
      const linked: NormalizedDocument = {
        ...parsed,
        parentDocId: v1Doc.docId,
        versionNumber: v1Doc.versionNumber + 1,
      };
      await saveDocumentRecord(linked, file, file.type);
      setV2Doc(linked);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = "";
    }
  };

  const handleRunDiff = async () => {
    if (!v1Doc || !v1Review || !v2Doc) return;
    setErrorMsg(null);
    if (!keys.some((k) => k.enabled)) {
      setErrorMsg("Configure at least one enabled API key before running Version Diff.");
      setSettingsOpen(true);
      return;
    }
    setRunning(true);
    try {
      const res = await executeVersionDiff({
        v1Doc,
        v1Review,
        v2Doc,
        keys,
        triages,
        deltaReview,
        customRubrics,
        proxyBaseUrl: proxyUrl,
      });
      setDiffResult(res);
      setSavedItems(res.items);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const displayItems = diffResult?.items ?? savedItems;
  const filteredItems = useMemo(
    () =>
      statusFilter === "ALL"
        ? displayItems
        : displayItems.filter((it) => it.status === statusFilter),
    [displayItems, statusFilter],
  );

  const scorecard = useMemo(() => {
    if (diffResult) return diffResult.summary;
    return {
      resolved: displayItems.filter((i) => i.status === "RESOLVED").length,
      partiallyResolved: displayItems.filter(
        (i) => i.status === "PARTIALLY_RESOLVED",
      ).length,
      unresolved: displayItems.filter((i) => i.status === "UNRESOLVED").length,
      regressed: displayItems.filter((i) => i.status === "REGRESSED").length,
      newIssues: displayItems.filter((i) => i.status === "NEW_ISSUE").length,
      totalV1Checked: displayItems.filter((i) => i.v1CommentId).length,
    };
  }, [diffResult, displayItems]);

  if (!v1Review || !v1Doc) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12 text-center">
        <h1 className="text-xl font-semibold">v1 Review not found</h1>
        <Link to="/" className="mt-4 inline-block text-sm underline">
          Return home
        </Link>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            to={`/review/${v1Review.reviewId}`}
            className="inline-flex items-center gap-1 text-xs font-medium text-stone-600 hover:text-stone-900 dark:text-slate-400 dark:hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to v1 Review
          </Link>
          <h1 className="mt-1 flex items-center gap-2 text-xl font-semibold">
            <GitCompare className="h-5 w-5" />
            Re-Review &amp; Version Diff — {v1Doc.title}
          </h1>
        </div>

        {displayItems.length > 0 && (
          <button
            type="button"
            onClick={() =>
              triggerBrowserDownload(
                `${v1Doc.docId}-changes-since-v1.md`,
                exportVersionDiffMarkdown(
                  v1Doc.title,
                  v2Doc?.title ?? "v2",
                  displayItems,
                ),
                "text/markdown",
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            Export &ldquo;Changes Since v1&rdquo; (.md)
          </button>
        )}
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {errorMsg}
        </div>
      )}

      {/* Upload v2 Box */}
      <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold">Upload Revised Document (v2)</h2>
            <p className="mt-1 text-xs text-stone-600 dark:text-slate-400">
              Links to v1 ({v1Doc.fileName}) and verifies which v1 issues are resolved, partially resolved, unresolved, or regressed.
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-stone-300 bg-stone-50 px-4 py-2 text-xs font-semibold hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700">
            <UploadCloud className="h-4 w-4" />
            {v2Doc ? `Loaded: ${v2Doc.fileName}` : "Upload v2 File"}
            <input
              type="file"
              accept=".pdf,.tex,.ltx,.zip,.md,.markdown,.txt,.docx,.pptx,.html,.htm,.xhtml"
              onChange={(e) => void handleV2FileUpload(e)}
              data-testid="v2-upload-input"
              className="hidden"
            />
          </label>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 pt-3 dark:border-slate-800">
          <label className="inline-flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={deltaReview}
              onChange={(e) => setDeltaReview(e.target.checked)}
            />
            Run targeted delta review on newly modified v2 sections (detects NEW_ISSUEs)
          </label>

          <button
            type="button"
            onClick={() => void handleRunDiff()}
            disabled={!v2Doc || running}
            data-testid="run-diff-btn"
            className="inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 dark:bg-amber-500 dark:text-slate-950"
          >
            <Play className="h-3.5 w-3.5" />
            {running ? "Analyzing v1 vs v2..." : "Run Version Diff"}
          </button>
        </div>
      </section>

      {/* Resolution Scorecard */}
      {displayItems.length > 0 && (
        <section
          data-testid="diff-scorecard"
          className="grid grid-cols-2 gap-3 sm:grid-cols-5"
        >
          {(
            [
              ["RESOLVED", "Resolved", scorecard.resolved],
              ["PARTIALLY_RESOLVED", "Partial", scorecard.partiallyResolved],
              ["UNRESOLVED", "Unresolved", scorecard.unresolved],
              ["REGRESSED", "Regressed", scorecard.regressed],
              ["NEW_ISSUE", "New Issues", scorecard.newIssues],
            ] as Array<[VersionDiffStatus, string, number]>
          ).map(([statusKey, label, count]) => (
            <button
              key={statusKey}
              type="button"
              onClick={() =>
                setStatusFilter((prev) => (prev === statusKey ? "ALL" : statusKey))
              }
              className={`rounded-2xl border p-3 text-left transition ${
                statusFilter === statusKey
                  ? "border-stone-900 ring-1 ring-stone-900 dark:border-amber-500 dark:ring-amber-500"
                  : "border-stone-200 bg-white dark:border-slate-800 dark:bg-slate-900"
              }`}
            >
              <div className="text-[11px] font-medium text-stone-500">{label}</div>
              <div className="mt-1 text-xl font-semibold">{count}</div>
            </button>
          ))}
        </section>
      )}

      {/* Diff Items */}
      <div className="space-y-3">
        {filteredItems.map((item) => (
          <div
            key={item.diffId}
            className="rounded-2xl border border-stone-200 bg-white p-4 text-xs shadow-xs dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${DIFF_BADGE[item.status]}`}
                >
                  {item.status}
                </span>
                {item.sectionPath && (
                  <span className="font-semibold">{item.sectionPath}</span>
                )}
              </div>
              <span className="text-stone-500">
                Confidence: {(item.confidence * 100).toFixed(0)}%
              </span>
            </div>

            <p className="mt-2 text-stone-700 dark:text-slate-300">
              {item.explanation}
            </p>

            {item.evidenceQuote && (
              <blockquote className="mt-2 border-l-2 border-stone-300 pl-2.5 italic text-stone-600 dark:border-slate-700 dark:text-slate-400">
                v2 evidence: &ldquo;{item.evidenceQuote}&rdquo;
              </blockquote>
            )}
          </div>
        ))}
      </div>
    </main>
  );
}
