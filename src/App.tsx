import { StartupPage } from "@/pages/StartupPage";
import { GuidePage } from "@/pages/GuidePage";
import { lazy, Suspense } from "react";
import { BriefPage } from "@/pages/BriefPage";
import { Routes, Route, Navigate } from "react-router-dom";
import { AppLayout } from "@/components/layout/AppLayout";
import { InboxPage } from "@/pages/InboxPage";
import { KnowledgePage } from "@/pages/KnowledgePage";
import { SourcesPage } from "@/pages/SourcesPage";

const SettingsPage = lazy(() => import("@/pages/SettingsPage").then((m) => ({ default: m.SettingsPage })));

const AskPage = lazy(() => import("@/pages/AskPage").then((m) => ({ default: m.AskPage })));

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<StartupPage />} />
      <Route element={<AppLayout />}>
        <Route path="/start" element={<GuidePage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/briefs" element={<BriefPage />} />
        <Route path="/ask" element={<Suspense fallback={null}><AskPage /></Suspense>} />
        <Route path="/knowledge" element={<KnowledgePage />} />
        <Route path="/sources" element={<SourcesPage />} />
        <Route path="/settings" element={<Suspense fallback={null}><SettingsPage /></Suspense>} />
        <Route path="*" element={<Navigate to="/inbox" replace />} />
      </Route>
    </Routes>
  );
}
