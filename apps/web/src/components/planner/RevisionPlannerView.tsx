import { useEffect, useMemo, useState } from "react";
import type {
  RevisionTriage,
  RevisionTriageStatus,
  Severity,
} from "@opendeepreview/core/schemas";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ClipboardCheck,
  Download,
  FileSpreadsheet,
  MessageSquare,
} from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { getRevisionsForReview, saveRevisionTriage } from "../../db/index.js";
import { useAppContext } from "../../state/app-context.js";
import {
  exportChecklist,
  exportRebuttalLetter,
  triggerBrowserDownload,
} from "../../state/exports.js";
import { buildKeyPoolRouter } from "../../state/review-coordinator.js";

const TRIAGE_OPTIONS: Array<{ value: RevisionTriageStatus; label: string }> = [
  { value: "AGREE", label: "Agree" },
  { value: "DISCUSS", label: "Discuss" },
  { value: "CLARIFY", label: "Clarify" },
  { value: "FIXED", label: "Fixed" },
  { value: "WONT_FIX", label: "Won't Fix" },
  { value: "UNTRIAGED", label: "Untriaged" },
];

export function RevisionPlannerView() {
  const { id } = useParams<{ id: string }>();
  const { documents, reviews, keys, proxyUrl } = useAppContext();

  const review = useMemo(
    () => reviews.find((r) => r.reviewId === id)?.result,
    [id, reviews],
  );
  const doc = useMemo(
    () => documents.find((d) => d.docId === review?.docId)?.doc,
    [documents, review?.docId],
  );

  const [triageMap, setTriageMap] = useState<Map<string, RevisionTriage>>(
    new Map(),
  );
  const [statusFilter, setStatusFilter] = useState<"ALL" | RevisionTriageStatus>(
    "ALL",
  );
  const [severityFilter, setSeverityFilter] = useState<"ALL" | Severity>("ALL");
  const [rebuttalPreview, setRebuttalPreview] = useState<string | null>(null);
  const [generatingRebuttal, setGeneratingRebuttal] = useState(false);

  useEffect(() => {
    if (!id) return;
    void getRevisionsForReview(id).then((rows) => {
      const m = new Map<string, RevisionTriage>();
      for (const r of rows) m.set(r.commentId, r);
      setTriageMap(m);
    });
  }, [id]);

  const upsertTriage = async (
    commentId: string,
    patch: Partial<Pick<RevisionTriage, "status" | "note" | "owner" | "priorityOrder">>,
  ) => {
    if (!review) return;
    const existing = triageMap.get(commentId);
    const next: RevisionTriage = {
      commentId,
      reviewId: review.reviewId,
      status: patch.status ?? existing?.status ?? "UNTRIAGED",
      note: patch.note ?? existing?.note ?? "",
      ...(patch.owner !== undefined
        ? patch.owner
          ? { owner: patch.owner }
          : {}
        : existing?.owner
          ? { owner: existing.owner }
          : {}),
      ...(patch.priorityOrder !== undefined
        ? { priorityOrder: patch.priorityOrder }
        : existing?.priorityOrder !== undefined
          ? { priorityOrder: existing.priorityOrder }
          : {}),
      updatedAt: new Date().toISOString(),
    };
    setTriageMap((prev) => {
      const copy = new Map(prev);
      copy.set(commentId, next);
      return copy;
    });
    await saveRevisionTriage(next);
  };

  const sortedComments = useMemo(() => {
    if (!review) return [];
    const list = [...review.anchoredComments].sort((a, b) => {
      const pa = triageMap.get(a.commentId)?.priorityOrder ?? Number.MAX_SAFE_INTEGER;
      const pb = triageMap.get(b.commentId)?.priorityOrder ?? Number.MAX_SAFE_INTEGER;
      return pa - pb;
    });
    return list.filter((c) => {
      if (severityFilter !== "ALL" && c.severity !== severityFilter) return false;
      const st = triageMap.get(c.commentId)?.status ?? "UNTRIAGED";
      if (statusFilter !== "ALL" && st !== statusFilter) return false;
      return true;
    });
  }, [review, severityFilter, statusFilter, triageMap]);

  const progressStats = useMemo(() => {
    if (!review) return { totalMajor: 0, addressedMajor: 0, total: 0, triaged: 0 };
    const majorOrCrit = review.anchoredComments.filter(
      (c) => c.severity === "CRITICAL" || c.severity === "MAJOR",
    );
    const isAddressed = (cid: string) => {
      const st = triageMap.get(cid)?.status;
      return st !== undefined && st !== "UNTRIAGED";
    };
    return {
      totalMajor: majorOrCrit.length,
      addressedMajor: majorOrCrit.filter((c) => isAddressed(c.commentId)).length,
      total: review.anchoredComments.length,
      triaged: review.anchoredComments.filter((c) => isAddressed(c.commentId)).length,
    };
  }, [review, triageMap]);

  if (!review || !doc) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12 text-center">
        <h1 className="text-xl font-semibold">Review not found</h1>
        <Link to="/" className="mt-4 inline-block text-sm underline">
          Return home
        </Link>
      </main>
    );
  }

  const pctMajor =
    progressStats.totalMajor > 0
      ? Math.round((progressStats.addressedMajor / progressStats.totalMajor) * 100)
      : progressStats.total > 0
        ? Math.round((progressStats.triaged / progressStats.total) * 100)
        : 100;

  const handleGenerateRebuttal = async (useLlm: boolean) => {
    setGeneratingRebuttal(true);
    try {
      const router =
        useLlm && keys.some((k) => k.enabled)
          ? buildKeyPoolRouter({ keys, proxyBaseUrl: proxyUrl })
          : undefined;
      const md = await exportRebuttalLetter(
        doc.title,
        review,
        Array.from(triageMap.values()),
        router,
      );
      setRebuttalPreview(md);
    } finally {
      setGeneratingRebuttal(false);
    }
  };

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link
            to={`/review/${review.reviewId}`}
            className="inline-flex items-center gap-1 text-xs font-medium text-stone-600 hover:text-stone-900 dark:text-slate-400 dark:hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Split-Pane Review
          </Link>
          <h1 className="mt-1 text-xl font-semibold">
            Revision Planner — {doc.title}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => {
              const { csv } = exportChecklist(review, Array.from(triageMap.values()));
              triggerBrowserDownload(`${doc.docId}-checklist.csv`, csv, "text/csv");
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            Checklist CSV
          </button>
          <button
            type="button"
            onClick={() => {
              const { markdown } = exportChecklist(review, Array.from(triageMap.values()));
              triggerBrowserDownload(
                `${doc.docId}-checklist.md`,
                markdown,
                "text/markdown",
              );
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800"
          >
            <ClipboardCheck className="h-3.5 w-3.5" />
            Checklist MD
          </button>
          <button
            type="button"
            onClick={() => void handleGenerateRebuttal(false)}
            disabled={generatingRebuttal}
            className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 font-semibold text-white hover:bg-stone-800 dark:bg-amber-500 dark:text-slate-950"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            {generatingRebuttal ? "Drafting..." : "Draft Rebuttal Letter"}
          </button>
        </div>
      </div>

      {/* Progress Card */}
      <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold" data-testid="planner-progress-text">
            {progressStats.addressedMajor}/{progressStats.totalMajor} Critical &amp; Major issues addressed ({progressStats.triaged}/{progressStats.total} total triaged)
          </span>
          <span className="font-semibold">{pctMajor}%</span>
        </div>
        <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-stone-100 dark:bg-slate-800">
          <div
            className="h-full rounded-full bg-emerald-600 transition-all dark:bg-emerald-500"
            style={{ width: `${pctMajor}%` }}
          />
        </div>

        <div className="mt-4 flex flex-wrap gap-2 text-xs">
          <select
            aria-label="Filter triage status"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as "ALL" | RevisionTriageStatus)
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="ALL">All Triage Statuses</option>
            {TRIAGE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter severity"
            value={severityFilter}
            onChange={(e) =>
              setSeverityFilter(e.target.value as "ALL" | Severity)
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="ALL">All Severities</option>
            <option value="CRITICAL">Critical</option>
            <option value="MAJOR">Major</option>
            <option value="MINOR">Minor</option>
            <option value="SUGGESTION">Suggestion</option>
          </select>
        </div>
      </section>

      {rebuttalPreview !== null && (
        <section className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Rebuttal / Response Draft</h2>
            <button
              type="button"
              onClick={() =>
                triggerBrowserDownload(
                  `${doc.docId}-rebuttal.md`,
                  rebuttalPreview,
                  "text/markdown",
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-stone-300 px-2.5 py-1 text-xs font-medium dark:border-slate-700"
            >
              <Download className="h-3.5 w-3.5" />
              Download .md
            </button>
          </div>
          <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap rounded-xl bg-stone-50 p-3 font-mono text-xs dark:bg-slate-950">
            {rebuttalPreview}
          </pre>
        </section>
      )}

      {/* Triage Cards */}
      <div className="space-y-3">
        {sortedComments.map((comment, idx) => {
          const triage = triageMap.get(comment.commentId);
          const activeStatus = triage?.status ?? "UNTRIAGED";
          const currentPriority = triage?.priorityOrder ?? idx + 1;

          return (
            <div
              key={comment.commentId}
              data-testid={`planner-item-${comment.commentId}`}
              className="rounded-2xl border border-stone-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="rounded bg-stone-100 px-2 py-0.5 font-bold dark:bg-slate-800">
                      {comment.severity}
                    </span>
                    <span className="text-stone-500">{comment.category}</span>
                  </div>
                  <h2 className="mt-1 text-sm font-semibold">{comment.summary}</h2>
                  <p className="mt-1 text-xs text-stone-600 dark:text-slate-400">
                    {comment.bodyMarkdown}
                  </p>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Increase priority"
                    onClick={() =>
                      void upsertTriage(comment.commentId, {
                        priorityOrder: Math.max(1, currentPriority - 1),
                      })
                    }
                    className="rounded border border-stone-300 p-1 hover:bg-stone-100 dark:border-slate-700"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <span className="px-1 text-xs font-mono">#{currentPriority}</span>
                  <button
                    type="button"
                    aria-label="Decrease priority"
                    onClick={() =>
                      void upsertTriage(comment.commentId, {
                        priorityOrder: currentPriority + 1,
                      })
                    }
                    className="rounded border border-stone-300 p-1 hover:bg-stone-100 dark:border-slate-700"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {TRIAGE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`triage-btn-${comment.commentId}-${opt.value}`}
                    onClick={() =>
                      void upsertTriage(comment.commentId, { status: opt.value })
                    }
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      activeStatus === opt.value
                        ? "border-stone-900 bg-stone-900 text-white dark:border-amber-500 dark:bg-amber-500 dark:text-slate-950"
                        : "border-stone-300 bg-stone-50 text-stone-700 hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <input
                  type="text"
                  value={triage?.owner ?? ""}
                  onChange={(e) =>
                    void upsertTriage(comment.commentId, { owner: e.target.value })
                  }
                  placeholder="Owner (e.g., Alice / Legal)..."
                  aria-label={`Owner for ${comment.summary}`}
                  className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
                <input
                  type="text"
                  value={triage?.note ?? ""}
                  onChange={(e) =>
                    void upsertTriage(comment.commentId, { note: e.target.value })
                  }
                  placeholder="Author response / action plan note..."
                  aria-label={`Response note for ${comment.summary}`}
                  className="sm:col-span-2 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                />
              </div>
            </div>
          );
        })}
      </div>
    </main>
  );
}
