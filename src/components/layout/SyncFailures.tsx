import { Link } from "react-router-dom";
import { isPartial } from "@/store/activity";
import { useLanguage } from "@/hooks/useLanguage";
import type { SyncResult, SyncLogEntry } from "@/types";

export function FailureCounts({ result }: { result: SyncResult | SyncLogEntry }) {
  const { t } = useLanguage();
  const { failedFetch = 0, failedInsert = 0, failedDistill = 0 } = result;
  if (!failedFetch && !failedInsert && !failedDistill) return null;
  const counts = [
    t("activity.saved", { n: result.itemsNew }),
    failedFetch && t("activity.fetch", { n: failedFetch }),
    failedInsert && t("activity.insert", { n: failedInsert }),
    failedDistill && t("activity.distill", { n: failedDistill }),
  ];
  return <p>{counts.filter(Boolean).join(" · ")}</p>;
}

export function SyncFailures({ result, onDismiss }: { result: SyncResult; onDismiss: () => void }) {
  const { t } = useLanguage();
  const partial = isPartial(result);
  return (
    <article className={partial
      ? "space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3"
      : "space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3"}>
      <strong>{t(partial ? "inbox.syncPartial" : "inbox.syncError")}</strong>
      <time className="ml-2 text-muted-foreground">{new Date(result.startedAt).toLocaleString()}</time>
      <FailureCounts result={result} />
      {result.error && <details>
        <summary className="cursor-pointer">{t("activity.details")}</summary>
        <p className="break-words text-muted-foreground">{result.error}</p>
      </details>}
      <div className="flex flex-wrap gap-3">
        {(!!result.failedFetch || !!result.failedInsert) && (
          <Link onClick={onDismiss} className="underline" to="/sources">{t("inbox.retrySources")}</Link>
        )}
        {!!result.failedDistill && <Link onClick={onDismiss} className="underline" to="/settings">{t("inbox.retryDistill")}</Link>}
      </div>
    </article>
  );
}
