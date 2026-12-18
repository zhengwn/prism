import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isTauri, SIDECAR_BASE } from "@/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Cpu, RefreshCw, Loader2 } from "lucide-react";
import { useLanguage } from "@/hooks/useLanguage";
import { Row } from "./Row";

export function SidecarStatusCard() {
  const { t } = useLanguage();
  const queryClient = useQueryClient();
  const desktop = isTauri();
  const { data: endpoint } = useQuery({
    queryKey: ["sidecar-endpoint"],
    queryFn: () => api.sidecarEndpoint(),
    enabled: desktop,
    staleTime: Infinity,
  });
  const { data: health, isPending, isError } = useQuery({
    queryKey: ["health"],
    queryFn: () => api.health(),
    refetchInterval: 10_000,
  });
  const healthy = health?.ok && !isError;

  // Give the replacement process a moment to bind before refreshing health.
  const restartMut = useMutation({
    mutationFn: () => api.restartSidecar(),
    onSuccess: async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await Promise.all(["health", "processing", "search-status", "privacy"].map(
        key => queryClient.invalidateQueries({ queryKey: [key] }),
      ));
    },
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-y-2">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4" />
            <CardTitle className="text-base">{t("settings.sidecarTitle")}</CardTitle>
          </div>
          <Badge variant={isPending ? "secondary" : healthy ? "default" : "destructive"}>
            {t(isPending ? "sidebar.sidecarChecking" : healthy ? "settings.healthy" : "settings.unreachable")}
          </Badge>
        </div>
        <CardDescription>{t("settings.sidecarDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <Row label={t("settings.endpoint")} value={desktop ? (endpoint ?? "—") : SIDECAR_BASE} mono />
        <Row label={t("settings.version")} value={healthy ? health.version : "—"} mono />
        <Row label={t("settings.sourcesCount")} value={healthy ? String(health.sourcesCount) : "—"} />
        <Row label={t("settings.itemsCount")} value={healthy ? String(health.itemsCount) : "—"} />
        <Row
          label={t("settings.uptime")}
          value={
            healthy
              ? t("settings.uptimeValue", { minutes: Math.floor(health.uptimeSec / 60), seconds: health.uptimeSec % 60 })
              : "—"
          }
        />
        <Separator className="my-1" />
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-xs text-muted-foreground">
            {t(desktop ? "settings.restartSidecarHint" : "settings.restartSidecarBrowserHint")}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => restartMut.mutate()}
            disabled={!desktop || restartMut.isPending}
            className="shrink-0"
          >
            {restartMut.isPending ? (
              <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-2 h-3.5 w-3.5" />
            )}
            {restartMut.isPending
              ? t("settings.restartSidecarPending")
              : t("settings.restartSidecar")}
          </Button>
        </div>
        {restartMut.isError && (
          <p className="text-xs text-destructive">
            {t("settings.restartSidecarError")}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
