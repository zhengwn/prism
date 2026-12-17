import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { useProcessing } from "@/hooks/useProcessing";
import { api } from "@/lib/api";

export function RetryTasks() {
  const { t } = useLanguage();
  const [offset, setOffset] = useState(0);
  const { control } = useProcessing();
  const { data, isError } = useQuery({
    queryKey: ["processing-tasks", offset],
    queryFn: () => api.retryTasks(11, offset),
    refetchInterval: 5000,
  });
  return (
    <section className="space-y-2">
      {(isError || control.isError) && <p role="alert">{t("processing.error")}</p>}
      {data?.slice(0, 10).map(({ itemId, stage, title, source, state, attempts, error }) => (
        <div key={itemId + stage} className="flex items-center gap-2 border-t pt-2">
          <div className="min-w-0 flex-1">
            <p className="truncate" title={title}>{title}</p>
            <p className="text-muted-foreground">
              {source} · {t(`processing.${stage}`)} · {t(state === "failed" ? "activity.taskFailed" : "activity.cancelled")} · {t("activity.attempts", { n: attempts })}
            </p>
            {error && <details><summary className="cursor-pointer">{t("activity.details")}</summary><p className="break-words">{error}</p></details>}
          </div>
          <Button variant="outline" size="sm" disabled={control.isPending} onClick={() =>
            control.mutate({ action: "retryTask", itemId, stage }, { onSuccess: () => setOffset(0) })}>
            {t("common.retry")}
          </Button>
        </div>
      ))}
      {offset > 0 && <Button variant="ghost" size="sm" onClick={() => setOffset(offset - 10)}>
        {t("activity.prev")}</Button>}
      {data && data.length > 10 && <Button variant="ghost" size="sm" onClick={() => setOffset(offset + 10)}>
        {t("activity.more")}</Button>}
    </section>
  );
}
