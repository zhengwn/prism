import { useState } from "react";
import { useProcessing } from "@/hooks/useProcessing";
import { useLanguage } from "@/hooks/useLanguage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function ProcessingPanel({ settings = false }: { settings?: boolean }) {
  const { t } = useLanguage();
  const { status, control, unavailable } = useProcessing();
  const [draft, setDraft] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  if (!status) return settings && unavailable ? <p>{t("processing.offline")}</p> : null;
  const { distill, embed, dailyLimit, used, vectorsAvailable } = status;
  const waiting = distill.queued + distill.running + embed.queued + embed.running;
  const retryable = distill.failed + embed.failed + distill.cancelled + embed.cancelled;
  const limited = dailyLimit > 0 && used >= dailyLimit;
  return (
    <section aria-label={t("processing.title")} className="space-y-2 border-y border-border bg-muted/30 px-4 py-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t("processing.title")}</h3>
        <span className="text-muted-foreground">{t("processing.calls", {
          used, limit: dailyLimit || t("processing.unlimited"),
        })}</span>
      </div>
      {(["distill", "embed"] as const).map((stage) => (
        <div key={stage} className="flex flex-wrap justify-between gap-1">
          <span>{t(`processing.${stage}`)}</span>
          <span className="text-muted-foreground">{t("processing.counts", { ...status[stage] })}</span>
        </div>
      ))}
      {limited && <p role="status">{t("processing.capped")}</p>}
      {status.keyInvalid && <p role="alert">{t("settings.redistill.keyInvalidHint")}</p>}
      {!status.configured && distill.queued > 0 && <p>{t("processing.noModel")}</p>}
      {!vectorsAvailable && embed.queued > 0 && <p>{t("processing.noVectors")}</p>}
      {status.pausedSources.length > 0 && <p>{t("processing.paused", { n: status.pausedSources.length })}</p>}
      {settings && (
        <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault();
          control.mutate({ action: "limit", dailyLimit: Number(draft ?? dailyLimit) },
            { onSuccess: () => setDraft(null) });
        }}>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="processing-limit">{t("processing.limit")}</label>
            <Input id="processing-limit" className="h-8 w-28" required type="number" min={0} max={1000000}
              value={draft ?? dailyLimit} onChange={(e) => setDraft(e.target.value)} />
            <Button type="submit" size="sm" disabled={control.isPending || draft === null}>{t("processing.save")}</Button>
          </div>
          <p className="text-muted-foreground">{t("processing.limitHint")}</p>
        </form>
      )}
      {(retryable > 0 || waiting > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {retryable > 0 && (
            <Button size="sm" variant="outline" disabled={control.isPending}
              onClick={() => control.mutate({ action: "retry" })}>{t("processing.retry", { n: retryable })}</Button>
          )}
          {waiting > 0 && (
            <Button size="sm" variant={confirm ? "destructive" : "outline"} disabled={control.isPending}
              onClick={() => {
                if (!confirm) return setConfirm(true);
                control.mutate({ action: "cancel" });
                setConfirm(false);
              }}>{t(confirm ? "processing.confirmCancel" : "processing.cancel")}</Button>
          )}
          {confirm && <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>{t("processing.keep")}</Button>}
        </div>
      )}
      {control.isError && <p role="alert" className="text-destructive">{t("processing.error")}</p>}
    </section>
  );
}
