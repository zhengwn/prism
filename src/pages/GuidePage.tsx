import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, Compass, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { useLanguage } from "@/hooks/useLanguage";
import { usePrismStore } from "@/store";
import { api } from "@/lib/api";
import { cn, localDay, parseHttpUrl } from "@/lib/utils";
import type { Source, SyncResult } from "@/types";
import { dismissGuide } from "@/lib/guide";
import { QuickNote } from "@/components/layout/Notes";
import { AddSourceDialog } from "./SourcesPage";

const steps = ["choose", "sync", "brief", "evidence", "backup"] as const;
const suggestions = [
  ["news", "src_hn"], ["development", "src_simon"], ["research", "src_huggingface"],
] as const;

export function GuidePage() {
  const { t, language } = useLanguage();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const selectItem = usePrismStore((s) => s.setSelectedItem);
  const recordManualJob = usePrismStore((s) => s.recordManualJob);
  const [step, setStep] = useState(0);
  const [source, setSource] = useState<Source>();
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [job, setJob] = useState<SyncResult>();
  const sources = useQuery({ queryKey: ["sources"], queryFn: api.listSources });
  const enabled = sources.data?.filter((s) => s.enabled) ?? [];
  const launch = useMutation({
    mutationFn: api.syncOne,
    onSuccess: (result) => { recordManualJob(result.jobId); setJob(result); },
  });
  const poll = useQuery({
    queryKey: ["guide-sync", job?.jobId], queryFn: () => api.getSyncStatus(job!.jobId),
    enabled: !!job && ["pending", "running"].includes(job.status),
    refetchIntervalInBackground: true,
    refetchInterval: (q) => q.state.data && !["pending", "running"].includes(q.state.data.status) ? false : 500,
  });
  const final = poll.data ?? job;
  const running = launch.isPending || (final && ["pending", "running"].includes(final.status));
  const cancel = useMutation({ mutationFn: api.cancelSync });
  useEffect(() => {
    if (!final || ["pending", "running"].includes(final.status)) return;
    for (const key of ["items", "sources", "health", "brief-days", "event-feed", "processing"]) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  }, [final, qc]);
  const brief = useQuery({
    queryKey: ["guide-brief", source?.id, job?.jobId],
    enabled: !!source && !!final && (final.status === "done" || final.itemsNew > 0) && !running,
    queryFn: async () => {
      const [latest] = await api.listItems({ sourceId: source!.id, limit: 1 });
      if (!latest) return null;
      const day = localDay(new Date(latest.publishedAt));
      const feed = await api.eventFeed({ day, includeMuted: true, q: source!.name.slice(0, 200),
        interest: false, offset: 0, limit: 50 });
      const event = feed.events.find((e) => e.articles.some((a) => a.itemId === latest.id));
      return { latest, day, event };
    },
  });
  const find = useMutation({
    mutationFn: (question: string) => api.ask({
      question, language, fromDay: null, toDay: null, sourceId: source!.id,
      eventId: null, tag: null, limit: 3, semantic: false, generate: false,
    }),
  });
  const backup = useMutation({ mutationFn: api.createBackup });
  const choose = (next: Source) => {
    launch.reset(); cancel.reset(); find.reset(); setJob(undefined);
    setSource(next); setStep(1);
  };
  const leave = () => {
    dismissGuide();
    selectItem(null);
    navigate("/inbox", { replace: true });
  };
  const selected = brief.data;
  return (
    <div className="h-full overflow-y-auto" data-testid="guide">
      <div className="mx-auto max-w-3xl space-y-4 p-4 lg:p-6">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <Compass className="h-5 w-5" />{t("nav.guide")}
          </div>
          <Button variant="ghost" size="sm" onClick={leave}>{t("guide.skip")}</Button>
        </header>
        {step === 0 && <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/40 p-4">
          <div className="min-w-0 flex-1 basis-64">
            <h2 className="text-lg font-semibold tracking-tight">{t("guide.writeTitle")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t("guide.writeHint")}</p>
          </div>
          <QuickNote inline />
        </section>}
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{t("guide.welcome")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("guide.intro")}</p>
        </div>
        <ol className="grid grid-cols-5 gap-1.5" aria-label={t("nav.guide")}>
          {steps.map((key, i) => (
            <li key={key} aria-current={step === i ? "step" : undefined}
              className={cn("flex flex-col items-start gap-1 border-t-2 pt-2 text-xs text-muted-foreground", i <= step && "border-primary text-foreground")}>
              <div className="flex h-5 w-5 items-center justify-center rounded-full bg-muted">
                {step > i || backup.isSuccess ? <Check className="h-3 w-3 text-success" /> : i + 1}
              </div>
              {t(`guide.${key}`)}
            </li>
          ))}
        </ol>
        <Card>
          <CardContent className="space-y-3 break-words p-4 text-sm">
            <h3 className="font-semibold">{t(step === 0 && sources.isSuccess && !enabled.length
              ? "guide.noEnabled" : `guide.${steps[step]}Title`)}</h3>
            {step === 0 && <>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2 empty:hidden">
                {suggestions.map(([key, id]) => {
                  const seed = enabled.find((s) => s.id === id);
                  return seed && <button type="button" key={key} onClick={() => choose(seed)}
                    className="min-w-0 break-words rounded-lg border border-border p-2.5 text-left hover:border-primary hover:bg-accent">
                    <span className="block font-medium">{t(`guide.${key}`)}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">{seed.name}</span>
                  </button>;
                })}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {enabled.length > 0 && <select value="" aria-label={t("guide.existing")}
                  className="h-9 min-w-0 flex-1 basis-48 rounded-md border border-input bg-background px-2"
                  onChange={(e) => { const next = enabled.find((s) => s.id === e.target.value); if (next) choose(next); }}>
                  <option value="">{t("guide.existing")}</option>
                  {enabled.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>}
                {sources.isError && <Button variant="outline" onClick={() => void sources.refetch()}>{t("common.retry")}</Button>}
                <Button variant="outline" data-testid="guide-add" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />{t("sources.addSource")}</Button>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {!!enabled.length && <>{t("guide.schedule")}{" "}</>}
                <Link className="text-primary underline" to="/sources">{t("guide.manage")}</Link>
              </p>
            </>}
            {step === 1 && source && <>
              <p>{source.name}</p>
              <p className="text-muted-foreground">{t("guide.syncNote")}</p>
              {running && <p role="status" className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t("settings.manualSyncRunning")}</p>}
              {job && running && <Button variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate(job.jobId)}>{t("inbox.syncCancel")}</Button>}
              {poll.isError && <Button variant="outline" onClick={() => void poll.refetch()}>{t("common.retry")}</Button>}
              {(launch.isError || cancel.isError || final?.status === "error") && <p role="alert" className="text-destructive">{t("guide.syncError")}</p>}
              {final?.status === "cancelled" && <p>{t("inbox.syncResultCancelled", { done: final.sourcesDone, total: final.sourcesTotal })}</p>}
              {brief.isError && <Button variant="outline" onClick={() => void brief.refetch()}>{t("common.retry")}</Button>}
              {brief.data === null && !running && <p role="status">{t("guide.empty")}</p>}
              {!running && final?.status === "done" && <p role="status">{t("inbox.syncResult", { new: final.itemsNew })}</p>}
              {!running && <div className="flex flex-wrap gap-2">
                {selected ? <Button data-testid="guide-read" onClick={() => { setQuery(selected.latest.titleEn.slice(0, 160)); setStep(2); }}>{t("guide.read")}<ArrowRight className="h-4 w-4" /></Button>
                  : <Button data-testid="guide-sync" disabled={brief.isFetching} onClick={() => { setJob(undefined); cancel.reset(); launch.mutate(source.id); }}>{t("guide.run")}</Button>}
                <Button variant="ghost" onClick={() => setStep(0)}>{t("guide.change")}</Button>
              </div>}
            </>}
            {step === 2 && selected && <>
              <p className="text-xs text-muted-foreground">{selected.day} · {source?.name}</p>
              {selected.event && <span className="text-xs text-primary">{t(`brief.${selected.event.kind}`)}</span>}
              {(selected.event?.articles ?? [{ itemId: selected.latest.id, title: selected.latest.titleEn,
                titleZh: selected.latest.titleZh, sourceName: selected.latest.sourceName, url: selected.latest.url }]).map((a) => (
                <div key={a.itemId} className="space-y-1 rounded-md border p-3">
                  <button className="text-left font-medium hover:underline" onClick={() => selectItem(a.itemId)}>
                    {(language === "zh" && a.titleZh) || a.title}
                  </button>
                  <p className="text-xs text-muted-foreground">{a.sourceName}</p>
                  {parseHttpUrl(a.url) && <a className="text-xs text-primary underline" href={a.url} target="_blank" rel="noopener noreferrer">{t("brief.original")}</a>}
                </div>
              ))}
              <p className="text-muted-foreground">{t("guide.briefHint")}</p>
              <Button data-testid="guide-check" onClick={() => setStep(3)}>{t("guide.check")}<ArrowRight className="h-4 w-4" /></Button>
            </>}
            {step === 3 && <>
              <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (query.trim()) find.mutate(query.trim()); }}>
                <Input aria-label={t("qa.question")} value={query} maxLength={500} onChange={(e) => { setQuery(e.target.value); find.reset(); }} />
                <Button data-testid="guide-find" type="submit" disabled={!query.trim() || find.isPending}>{t("qa.find")}</Button>
              </form>
              <p className="text-xs text-muted-foreground">{t("qa.localOnly")}</p>
              {find.isError && <p role="alert">{t("qa.error")}</p>}
              {find.data?.unitEvidence?.map((unit) => (
                <div key={unit.id} className="space-y-2">
                  <button className="text-left font-medium underline" onClick={() => selectItem(unit.itemId, unit.quote)}>
                    {unit.title} · {t("review.version", { n: unit.revision })}
                  </button>
                  {!unit.usable && <span className="ml-2">{t("qa.referenceOnly")}</span>}
                  <blockquote className="border-l-2 pl-3">{unit.quote}</blockquote>
                </div>
              ))}
              {find.data?.evidence.length === 0 && !find.data.unitEvidence?.length && <p role="status">{t("qa.noMatches")}</p>}
              {find.data?.evidence.map((e) => <div key={e.itemId} className="space-y-2">
                <button className="text-left font-medium text-primary hover:underline" onClick={() => selectItem(e.itemId)}>{e.title}</button>
                <blockquote className="whitespace-pre-wrap border-l-2 border-primary pl-3">{e.excerpt}</blockquote>
                <p className="text-xs text-muted-foreground">{e.sourceName} · {e.day}</p>
              </div>)}
              {(!!find.data?.evidence.length || !!find.data?.unitEvidence?.length) && <Button data-testid="guide-protect" onClick={() => setStep(4)}>{t("guide.protect")}</Button>}
            </>}
            {step === 4 && <>
              <p className="text-muted-foreground">{t("backup.description")}</p>
              {backup.isError && <p role="alert">{t("backup.error")}</p>}
              {backup.data ? <>
                <p role="status" className="select-text text-success">{t("backup.saved", { path: backup.data.path })}</p>
                <Button data-testid="guide-finish" onClick={leave}>{t("guide.finish")}<Check className="h-4 w-4" /></Button>
              </> : <Button data-testid="guide-backup" disabled={backup.isPending} onClick={() => backup.mutate()}>{t(backup.isPending ? "backup.busy" : "backup.create")}</Button>}
            </>}
          </CardContent>
        </Card>
        <details className="space-y-2 text-xs leading-relaxed text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">{t("guide.example")}</summary>
          <p>{t("guide.exampleBody")}</p>
          <p>{t("guide.agent")}</p>
        </details>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("guide.notice")} <Link className="text-primary underline" to="/settings#privacy">{t("privacy.title")}</Link>
        </p>
      </div>
      <AddSourceDialog open={adding} onOpenChange={setAdding} onCreated={(newSource) => {
        void qc.invalidateQueries({ queryKey: ["sources"] });
        choose(newSource);
      }} />
    </div>
  );
}
