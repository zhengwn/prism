import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { guideDismissed } from "@/lib/guide";

// A one-file build can spend several seconds unpacking before it listens.
// Never mount the workspace or start its data queries during this window.
export function StartupPage() {
  const { t } = useLanguage();
  const [stage, setStage] = useState<"opening" | "slow" | "timeout">("opening");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const slow = window.setTimeout(() => setStage("slow"), 6000);
    const timeout = window.setTimeout(() => setStage("timeout"), 30000);
    return () => { window.clearTimeout(slow); window.clearTimeout(timeout); };
  }, [attempt]);

  const health = useQuery({
    queryKey: ["health"],
    queryFn: () => api.health(),
    retry: false,
    networkMode: "always",
    // The WebView can be hidden while the bundled Sidecar starts.
    refetchIntervalInBackground: true,
    refetchInterval: stage === "timeout" ? 3000 : 1000,
  });
  if (health.data?.ok) {
    return <Navigate to={health.data.itemsCount || guideDismissed() ? "/inbox" : "/start"} replace />;
  }

  return (
    <main className="grid h-screen place-items-center bg-background px-6 text-center" data-testid="startup">
      <div className="w-full max-w-sm">
        <img className="mx-auto h-16 w-16" src="/favicon.svg" alt="" />
        <h1 className="mt-4 text-3xl font-semibold tracking-tight">Prism</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t("common.appTagline")}</p>
        {stage === "timeout" ? (
          <div className="mt-8 space-y-4">
            <div role="alert">
              <p className="font-medium">{t("startup.timeout")}</p>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("startup.help")}</p>
            </div>
            <Button disabled={health.isFetching} onClick={() => {
              setStage("opening");
              setAttempt((count) => count + 1);
              void health.refetch();
            }}><RefreshCw className="h-4 w-4" />{t("common.retry")}</Button>
          </div>
        ) : (
          <div className="mt-8 flex items-center justify-center gap-2 text-sm" role="status">
            <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden />
            {t(stage === "slow" ? "startup.slow" : "guide.starting")}
          </div>
        )}
        {stage !== "opening" && (
          <Link to="/settings" className="mt-5 inline-block text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">
            {t("startup.settings")}
          </Link>
        )}
      </div>
    </main>
  );
}
