import {
  BookOpenCheck,
  KeyRound,
  Moon,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useAppContext } from "../../state/app-context.js";

export function TopNav({ activeReviewId }: { activeReviewId?: string }) {
  const {
    keys,
    vaultLocked,
    theme,
    toggleTheme,
    setSettingsOpen,
    runStatus,
  } = useAppContext();
  const location = useLocation();

  const healthyCount = keys.filter(
    (k) => k.enabled && k.circuitState === "HEALTHY",
  ).length;

  return (
    <header className="sticky top-0 z-30 border-b border-stone-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
      <div className="mx-auto flex max-w-[1600px] items-center justify-between gap-4 px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-4">
          <Link
            to="/"
            className="flex items-center gap-2.5 text-stone-900 no-underline dark:text-slate-100"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-stone-900 text-stone-50 dark:bg-amber-500 dark:text-slate-950">
              <BookOpenCheck className="h-4.5 w-4.5" />
            </span>
            <div>
              <span className="block text-sm font-semibold tracking-tight">
                OpenDeepReview
              </span>
              <span className="hidden text-[11px] text-stone-500 sm:block dark:text-slate-400">
                Local-First Academic &amp; Corporate Peer Review
              </span>
            </div>
          </Link>

          {activeReviewId && (
            <nav
              aria-label="Review workspace navigation"
              className="hidden items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 p-0.5 text-xs font-medium md:flex dark:border-slate-700 dark:bg-slate-800"
            >
              <Link
                to={`/review/${activeReviewId}`}
                className={`rounded-md px-2.5 py-1 transition ${
                  location.pathname === `/review/${activeReviewId}`
                    ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                    : "text-stone-600 hover:text-stone-900 dark:text-slate-300"
                }`}
              >
                Workspace
              </Link>
              <Link
                to={`/review/${activeReviewId}/plan`}
                className={`rounded-md px-2.5 py-1 transition ${
                  location.pathname.endsWith("/plan")
                    ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                    : "text-stone-600 hover:text-stone-900 dark:text-slate-300"
                }`}
              >
                Revision Planner
              </Link>
              <Link
                to={`/review/${activeReviewId}/diff`}
                className={`rounded-md px-2.5 py-1 transition ${
                  location.pathname.endsWith("/diff")
                    ? "bg-white text-stone-900 shadow-xs dark:bg-slate-700 dark:text-white"
                    : "text-stone-600 hover:text-stone-900 dark:text-slate-300"
                }`}
              >
                Version Diff (v2)
              </Link>
            </nav>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          {runStatus.running && (
            <div
              role="status"
              className="hidden items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900 sm:flex dark:border-amber-700/60 dark:bg-amber-950/50 dark:text-amber-200"
            >
              <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
              <span className="max-w-[220px] truncate">{runStatus.message}</span>
            </div>
          )}

          <span className="hidden items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-800 lg:inline-flex dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            Zero Server Storage
          </span>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            data-testid="key-pool-pill"
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
              vaultLocked
                ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-200"
                : healthyCount > 0
                  ? "border-stone-300 bg-white text-stone-800 hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                  : "border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            {vaultLocked
              ? "Vault Locked"
              : healthyCount > 0
                ? `${healthyCount} Key${healthyCount === 1 ? "" : "s"} Ready`
                : "Configure API Keys"}
          </button>

          <button
            type="button"
            onClick={() => void toggleTheme()}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-stone-200 bg-white text-stone-700 hover:bg-stone-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
