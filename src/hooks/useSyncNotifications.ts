import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";
import { useLanguage } from "@/hooks/useLanguage";
import { localDay } from "@/lib/utils";
import { notify } from "@/lib/notifications";

/**
 * useSyncNotifications — fire an OS notification when a background sync
 * brings in new items.
 *
 * Mounted once (in AppLayout). While notifications are enabled it polls the
 * recent sync jobs. Finished jobs in the first response are already
 * known. Later responses notify once for each new background completion.
 */
export function useSyncNotifications() {
  const enabled = usePrismStore((s) => s.notificationsEnabled);
  const manualJobIds = usePrismStore((s) => s.manualJobIds);
  const { t } = useLanguage();

  const checking = useRef(false);
  const announced = useRef("");
  const seenFinishedJobs = useRef<Set<string> | null>(null);

  const { data: jobs, isFetching, isSuccess } = useQuery({
    queryKey: ["sync-jobs-notify"],
    queryFn: () => api.getSyncJobs(20),
    enabled,
    staleTime: 0,
    refetchInterval: enabled ? 45_000 : false,
    refetchIntervalInBackground: true,
  });

  useEffect(() => {
    if (!enabled) {
      seenFinishedJobs.current = null;
      return;
    }
    if (isFetching || !isSuccess) return;

    const finished = jobs.filter((job) => job.status === "done" || job.status === "error");
    const seen = seenFinishedJobs.current;
    seenFinishedJobs.current = new Set(finished.map((job) => job.jobId));
    if (!seen) return;

    for (const job of finished) {
      if (seen.has(job.jobId) || manualJobIds.includes(job.jobId) || job.itemsNew === 0) continue;
      const send = async () => {
        const today = localDay();
        const marker = "prism-last-brief-notification";
        try { announced.current ||= localStorage.getItem(marker) ?? ""; } catch { /* session only */ }
        if (job.status === "done" && !checking.current && announced.current !== today) {
          checking.current = true;
          try {
            const edition = (await api.editions()).find((entry) => entry.day === today);
            if (!usePrismStore.getState().notificationsEnabled) return;
            if (edition?.count) {
              await notify(t("brief.notification"), t("brief.notificationBody", { n: edition.count, items: job.itemsNew }));
              announced.current = today;
              try { localStorage.setItem(marker, today); } catch { /* session only */ }
              return;
            }
          } catch {
            // Keep the ordinary sync notification if the archive is unavailable.
          } finally {
            checking.current = false;
          }
        }
        await notify(
          t(job.status === "error" ? "inbox.syncPartial" : "notifications.newItemsTitle"),
          t("notifications.newItemsBody", { n: job.itemsNew }),
        );
      };
      void send().catch((error) => console.error("[prism] notification failed:", error));
    }
  }, [jobs, enabled, isFetching, isSuccess, manualJobIds, t]);
}
