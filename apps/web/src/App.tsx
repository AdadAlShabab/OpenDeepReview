import { BrowserRouter, Navigate, Route, Routes, useMatch } from "react-router-dom";
import { VersionDiffView } from "./components/diff/VersionDiffView.js";
import { TopNav } from "./components/layout/TopNav.js";
import { RevisionPlannerView } from "./components/planner/RevisionPlannerView.js";
import { ReviewWorkspace } from "./components/review/ReviewWorkspace.js";
import { SettingsModal } from "./components/settings/SettingsModal.js";
import { LandingView } from "./components/upload/LandingView.js";
import { AppProvider } from "./state/app-context.js";

function AppRoutes() {
  const reviewMatch = useMatch("/review/:id/*");
  const activeReviewId = reviewMatch?.params.id;

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900 dark:bg-slate-950 dark:text-slate-100">
      <TopNav activeReviewId={activeReviewId} />
      <Routes>
        <Route path="/" element={<LandingView />} />
        <Route path="/review/:id" element={<ReviewWorkspace />} />
        <Route path="/review/:id/plan" element={<RevisionPlannerView />} />
        <Route path="/review/:id/diff" element={<VersionDiffView />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <SettingsModal />
    </div>
  );
}

export function App({ RouterComponent = BrowserRouter }: { RouterComponent?: typeof BrowserRouter }) {
  return (
    <AppProvider>
      <RouterComponent>
        <AppRoutes />
      </RouterComponent>
    </AppProvider>
  );
}
