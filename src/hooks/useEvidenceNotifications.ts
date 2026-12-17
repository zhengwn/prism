import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { notify } from "@/lib/notifications";
import { usePrismStore } from "@/store";

// The backend checks local FTS only. Never expose questions on a lock screen.
export function useEvidenceNotifications() {
  const enabled = usePrismStore((s) => s.notificationsEnabled);
  const { t } = useLanguage();
  const previous = useRef<Map<string, number> | null>(null);
  const { data } = useQuery({
    queryKey: ["saved-questions"],
    queryFn: api.savedQuestions,
    enabled,
    refetchInterval: enabled ? 60_000 : false,
    refetchIntervalInBackground: true,
  });

  useEffect(() => {
    if (!enabled) {
      previous.current = null;
      return;
    }
    if (!data) return;
    const last = previous.current;
    previous.current = new Map(data.map((q) => [q.id, q.newCount]));
    if (!last) return;
    const added = data.filter((q) => q.newCount > (last.get(q.id) ?? q.newCount));
    if (added.length) void notify(t("qa.alertTitle"), t("qa.alertBody", { n: added.length })).catch(() => {});
  }, [data, enabled, t]);
}
