import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, ListChecks, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { useActivity } from "@/store/activity";
import { ProcessingPanel } from "./ProcessingPanel";
import { useProcessingUpdates } from "@/hooks/useProcessing";
import { RetryTasks } from "./RetryTasks";
import { SyncFailures } from "./SyncFailures";

const readKey = "prism.activity.read";
function loadRead(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(readKey) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch { return []; }
}

export function ActivityCenter() {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [panel, setPanel] = useState<"tasks" | "notifications" | null>(null);
  const [read, setRead] = useState(loadRead);
  const { status, unavailable } = useProcessingUpdates();
  const { recent, toast, notify } = useActivity();
  const qc = useQueryClient();
  const history = useQuery({
    queryKey: ["activity-jobs"], queryFn: () => api.getSyncJobs(20),
    refetchInterval: 5000,
  });
  const cancel = useMutation({
    mutationFn: api.cancelSync,
    onSuccess: () => history.refetch(),
  });
  const jobs = [...new Map([...(history.data ?? []), ...recent].map((j) => [j.jobId, j])).values()]
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, 20);
  const running = jobs.filter((j) => j.status === "running" || j.status === "pending");
  const errors = jobs.filter((j) => j.status === "error");
  const failed = status ? status.distill.failed + status.embed.failed : 0;
  const pending = running.length + (status ? status.distill.running + status.distill.queued +
    status.embed.running + status.embed.queued : 0);
  const unread = errors.filter((j) => !read.includes(j.jobId));
  const finished = jobs.filter((j) => !running.includes(j)).map((j) => j.jobId).join(",");
  useEffect(() => {
    if (!finished) return;
    for (const key of ["items", "item", "sources", "sync-history", "processing"]) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  }, [finished, qc]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => notify(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast, notify]);

  function open(next: NonNullable<typeof panel>) {
    setPanel(next);
    notify(null);
    if (!dialog.current?.open) dialog.current?.showModal();
    if (next === "notifications" && unread.length) {
      const ids = [...unread.map((j) => j.jobId), ...read].slice(0, 100);
      setRead(ids);
      try { localStorage.setItem(readKey, JSON.stringify(ids)); } catch { /* session only */ }
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => open("tasks")} aria-label={t("activity.tasks")}>
        <ListChecks className="h-4 w-4" />
        <span className="hidden lg:inline">{t("activity.tasks")}</span>
        {pending > 0 && <span className="tabular-nums">{pending}</span>}
      </Button>
      <Button variant="ghost" size="icon" className="relative h-8 w-8"
        onClick={() => open("notifications")} aria-label={t("activity.notifications")}>
        <Bell className="h-4 w-4" />
        {(unread.length > 0 || failed > 0) &&
          <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-warning" data-testid="activity-dot" />}
      </Button>
      {toast && <div role="status" data-testid="sync-toast"
        className="fixed bottom-5 right-5 z-50 max-w-sm rounded-lg border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-lg">
        {toast.kind === "warning" && <span aria-hidden className="mr-2 inline-block h-2 w-2 rounded-full bg-warning" />}
        {toast.text}
        {(toast.kind === "error" || toast.kind === "warning") &&
          <button className="ml-3 underline" onClick={() => open("notifications")}>{t("activity.notifications")}</button>}
      </div>}
      <dialog ref={dialog} onClose={() => setPanel(null)} aria-labelledby="activity-title"
        className="m-auto max-h-[80vh] w-[min(32rem,92vw)] overflow-auto rounded-xl border bg-card text-card-foreground shadow-xl backdrop:bg-foreground/20"
        onClick={(e) => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
        {panel && <div className="space-y-3 p-4 text-xs">
          <div className="flex items-center justify-between">
            <h2 id="activity-title" className="text-base font-semibold">{t(`activity.${panel}`)}</h2>
            <Button size="icon" variant="ghost" aria-label={t("common.close")} onClick={() => dialog.current?.close()}>
              <X className="h-4 w-4" />
            </Button>
          </div>
          {(history.isError || unavailable) && <p role="alert">{t("processing.offline")}</p>}
          {panel === "tasks" ? (
            <>
              {running.map((job) => (
                <div key={job.jobId} className="flex items-center justify-between">
                  {t("processing.collecting", { done: job.sourcesDone, total: job.sourcesTotal, n: job.itemsNew })}
                  <Button size="sm" variant="outline" disabled={cancel.isPending}
                    onClick={() => cancel.mutate(job.jobId)}>{t("inbox.syncCancel")}</Button>
                </div>
              ))}
              {cancel.isError && <p role="alert">{t("inbox.syncCancelError")}</p>}
              <ProcessingPanel />
              {status && failed + status.distill.cancelled + status.embed.cancelled > 0 &&
                <RetryTasks />}
              <h3 className="font-semibold">{t("activity.history")}</h3>
              {jobs.filter((j) => !running.includes(j)).map((j) => (
                <div key={j.jobId} className="flex flex-wrap justify-between gap-1 border-t pt-2">
                  <time>{new Date(j.startedAt).toLocaleString()}</time>
                  {j.status === "error" ? <button className="underline" onClick={() => open("notifications")}>
                    {t("activity.details")}</button> : j.status === "cancelled"
                    ? t("inbox.syncResultCancelled", { done: j.sourcesDone, total: j.sourcesTotal })
                    : t("inbox.syncResult", { new: j.itemsNew })}
                </div>
              ))}
            </>
          ) : (
            <>
              {failed > 0 && <button className="underline" onClick={() => open("tasks")}>
                {t("activity.failed", { n: failed })}</button>}
              {!history.isError && !history.isPending && !unavailable && !errors.length && !failed &&
                <p className="text-muted-foreground">{t("activity.empty")}</p>}
              {errors.map((j) => <SyncFailures key={j.jobId} result={j} onDismiss={() => dialog.current?.close()} />)}
            </>
          )}
        </div>}
      </dialog>
    </>
  );
}
