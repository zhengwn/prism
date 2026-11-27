import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";
import { useLanguage } from "@/hooks/useLanguage";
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

    const finished = jobs.filter((job) => job.status === "done");
    const seen = seenFinishedJobs.current;
    seenFinishedJobs.current = new Set(finished.map((job) => job.jobId));
    if (!seen) return;

    for (const job of finished) {
      if (seen.has(job.jobId) || manualJobIds.includes(job.jobId) || job.itemsNew === 0) continue;
      void notify(
        t("notifications.newItemsTitle"),
        t("notifications.newItemsBody", { n: job.itemsNew }),
      ).catch((error) => console.error("[prism] notification failed:", error));
    }
  }, [jobs, enabled, isFetching, isSuccess, manualJobIds, t]);
}
