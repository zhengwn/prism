import { useModelAccess } from "@/hooks/useModelAccess";
import { ModelNotice } from "@/components/layout/ModelNotice";
import { UnitAnswer } from "./UnitAnswer";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, ExternalLink, FileDown, MessageSquareText, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { parseHttpUrl } from "@/lib/utils";
import { usePrismStore } from "@/store";
import type { Answer, Evidence, Question } from "@/types";

const selectStyle = "h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground";

export function AskPage() {
  const { t, language } = useLanguage();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const focusProblem = usePrismStore((s) => s.focusProblem);
  const local = params.has("library");
  const active = usePrismStore((s) => s.activeProblem);
  const qc = useQueryClient();
  const [form, setForm] = useState<Question>({
    question: local ? active : "", language, fromDay: null, toDay: null, sourceId: null, tag: null,
    eventId: params.get("event"), limit: 10, semantic: !local, generate: !local,
  });
  const access = useModelAccess();
  const search = useQuery({ queryKey: ["search-status"], queryFn: api.searchStatus });
  const canGenerate = !access.answers;
  const canSearch = !access.vectors && !search.isError && !!search.data?.available;
  const blockGeneration = !canGenerate && access.answers !== "checking";
  const blockSearch = (!!access.vectors && access.vectors !== "checking") ||
    (!search.isPending && (search.isError || !search.data?.available));
  // Losing a capability must not silently opt an existing question back in on reconnect.
  useEffect(() => {
    if (!blockGeneration && !blockSearch) return;
    setForm(prev => ({
      ...prev,
      generate: !blockGeneration && prev.generate,
      // With only a vector provider, let the user opt in per question.
      semantic: !blockGeneration && !blockSearch && prev.semantic,
    }));
  }, [blockGeneration, blockSearch]);
  const [eventSearch, setEventSearch] = useState("");
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setFilter(eventSearch.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [eventSearch]);
  const sources = useQuery({ queryKey: ["sources"], queryFn: api.listSources });
  const tags = useQuery({ queryKey: ["tags"], queryFn: api.listTags });
  const events = useQuery({
    queryKey: ["qa-events", filter, form.eventId],
    queryFn: () => api.eventFeed({ q: filter, includeMuted: true, interest: false, offset: 0, limit: 50,
      eventId: form.eventId ?? undefined }),
    enabled: !!form.eventId || !!filter,
  });
  const saved = useQuery({ queryKey: ["saved-questions"], queryFn: api.savedQuestions, refetchInterval: 60_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["saved-questions"] });
  const save = useMutation({ mutationFn: api.saveQuestion, onSuccess: refresh });
  const forget = useMutation({
    mutationFn: api.forgetQuestion,
    onSuccess: (_, id) => {
      if (saved.data?.find((s) => s.id === id)?.request.question === active) focusProblem("");
      refresh();
    },
  });
  const [history, setHistory] = useState<Question | undefined>(local && active ? form : undefined);
  const [offset, setOffset] = useState(0);
  const timeline = useQuery({
    queryKey: ["qa-timeline", history, offset], queryFn: () => api.timeline(history!, offset),
    enabled: !!history, staleTime: 0,
  });
  const ask = useMutation({
    mutationFn: ({ query, id }: { query: Question; id?: string }) => id ? api.revisit(id) : api.ask(query),
    onSuccess: () => {
      refresh();
      void qc.invalidateQueries({ queryKey: ["processing"] });
    },
  });
  const update = (patch: Partial<Question>) => {
    setForm(prev => ({
      ...prev, ...patch,
      generate: canGenerate && (patch.generate ?? prev.generate),
      semantic: canSearch && (patch.semantic ?? prev.semantic),
    }));
    setHistory(undefined);
    ask.reset();
    save.reset();
  };
  const query = {
    ...form, generate: canGenerate && form.generate, semantic: canSearch && form.semantic,
    question: form.question.trim(), tag: form.tag?.trim() || null,
  };
  const match = saved.data?.find(({ request }) =>
    (Object.keys(query) as (keyof Question)[]).every((key) => query[key] === request[key]));
  const reversed = !!(form.fromDay && form.toDay && form.fromDay > form.toDay);
  const invalid = access.disconnected || reversed || !query.question || (!!eventSearch.trim() && !form.eventId);
  const result = ask.data;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-4 p-5">
        <header className="space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <MessageSquareText className="h-5 w-5 text-primary" />{t("nav.ask")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("qa.description")}</p>
        </header>
        <form className="space-y-3" onSubmit={(e) => {
          e.preventDefault();
          if (invalid || ask.isPending) return;
          setHistory(undefined);
          ask.mutate({ query, id: match?.id });
        }}>
          <fieldset disabled={ask.isPending} className="min-w-0 space-y-3">
            <textarea className="min-h-24 w-full resize-y rounded-lg border border-input bg-card p-3 text-sm focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="qa-question" maxLength={500} aria-label={t("qa.question")} placeholder={t("qa.placeholder")}
              value={form.question} onChange={(e) => update({ question: e.target.value, language })} />
            <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground xl:grid-cols-4">
              <label>{t("qa.from")}<Input type="date" className="text-foreground" value={form.fromDay ?? ""}
                onChange={(e) => update({ fromDay: e.target.value || null })} /></label>
              <label>{t("qa.to")}<Input type="date" className="text-foreground" value={form.toDay ?? ""}
                onChange={(e) => update({ toDay: e.target.value || null })} /></label>
              <label className="min-w-0">{t("qa.source")}
                <select className={selectStyle} value={form.sourceId ?? ""} onChange={(e) => update({ sourceId: e.target.value || null })}>
                  <option value="">{t("qa.allSources")}</option>
                  {sources.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  {form.sourceId && !sources.data?.some((s) => s.id === form.sourceId) &&
                    <option value={form.sourceId}>{form.sourceId}</option>}
                </select>
              </label>
              <label>{t("qa.tag")}
                <Input className="text-foreground" list="qa-tags" maxLength={100} placeholder={t("qa.anyTag")}
                  value={form.tag ?? ""} onChange={(e) => update({ tag: e.target.value || null })} />
                <datalist id="qa-tags">{tags.data?.map((v) => <option key={v.tag} value={v.tag} />)}</datalist>
              </label>
            </div>
            <div className="flex flex-wrap items-end gap-2 text-xs text-muted-foreground">
              {!form.eventId && <label className="min-w-0 flex-1">{t("qa.event")}
                <Input className="text-foreground" maxLength={200} placeholder={t("qa.eventSearch")}
                  value={eventSearch} onChange={(e) => { setEventSearch(e.target.value); update({ eventId: null }); }} /></label>}
              {(form.eventId || filter) && (
                <label className="min-w-0 flex-1">{t("qa.eventFilter")}
                  <select className={selectStyle} value={form.eventId ?? ""} onChange={(e) => {
                    update({ eventId: e.target.value || null });
                    setEventSearch(""); setFilter("");
                  }}>
                    <option value="">{t(form.eventId ? "qa.allEvents" : "qa.chooseEvent")}</option>
                    {events.data?.events.map((event) => <option key={event.eventId} value={event.eventId}>
                      {(language === "zh" && event.articles[0].titleZh) || event.articles[0].title}
                    </option>)}
                    {form.eventId && !events.data?.events.some((e) => e.eventId === form.eventId) &&
                      <option value={form.eventId}>{form.eventId}</option>}
                  </select>
                </label>
              )}
            </div>
            {reversed && <p className="text-xs text-destructive" role="alert">{t("qa.reversed")}</p>}
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" disabled={!canSearch} checked={query.semantic}
                onChange={(e) => update({ semantic: e.target.checked })} />{t("qa.semantic")}</label>
              <label className="flex items-center gap-2"><input type="checkbox" disabled={!canGenerate} checked={query.generate}
                onChange={(e) => update({ generate: e.target.checked })} />{t("qa.generate")}</label>
            </div>
            <div className="space-y-1">
              <ModelNotice reason={access.answers} />
              {canGenerate && !canSearch && !access.vectors && !search.isPending && (
                <p className="text-xs text-muted-foreground">{t("processing.noVectors")}</p>
              )}
              {access.vectors === "private" && !access.answers && <ModelNotice reason="private" />}
              {!access.disconnected && <p className="text-xs leading-relaxed text-muted-foreground">
                {t(query.semantic && query.generate ? "qa.privacy" : query.semantic ? "access.semanticOnly"
                  : query.generate ? "access.answerOnly" : "qa.localOnly")}
              </p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button data-testid="qa-submit" type="submit" disabled={invalid}>
                <Search className="h-4 w-4" />{t(ask.isPending ? "qa.working" : query.generate ? "qa.ask" : "qa.find")}
              </Button>
              <Button variant="outline" disabled={invalid}
                onClick={() => { setOffset(0); setHistory(query); }}>{t("qa.timeline")}</Button>
              <Button variant="ghost" disabled={invalid || !!match || save.isPending}
                onClick={() => save.mutate(query)}>
                <Bookmark className="h-4 w-4" />{t(match ? "qa.saved" : "qa.save")}
              </Button>
            </div>
          </fieldset>
        </form>
        {(ask.isError || save.isError || forget.isError || timeline.isError || saved.isError || events.isError) &&
          <p role="alert" className="text-sm text-destructive">{t("qa.error")}</p>}
        {ask.isPending && <Skeleton className="h-32 w-full" />}
        {history ? (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{t("qa.timeline")}</h3>
              {local && <Button size="sm" variant="outline" onClick={() => {
                focusProblem(history.question);
                navigate("/knowledge");
              }}>{t("units.back")}</Button>}
            </div>
            <p className="text-xs text-muted-foreground">{t("qa.timelineHint")}</p>
            {timeline.isPending && <Skeleton className="h-28 w-full" />}
            {timeline.data?.evidence.length === 0 && <p>{t("qa.noMatches")}</p>}
            {timeline.data?.evidence.map((entry) => <EvidenceCard key={entry.itemId} entry={entry} problem={history.question} />)}
            <div className="flex justify-between">
              <Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(offset - history.limit)}>{t("brief.prev")}</Button>
              <Button size="sm" variant="outline" disabled={!timeline.data?.hasMore} onClick={() => setOffset(offset + history.limit)}>{t("brief.next")}</Button>
            </div>
          </section>
        ) : result && <AnswerView key={result.observedAt} result={result} refresh={() => {
          ask.mutate({ query: { ...result.request, generate: false, semantic: false } });
        }} />}
        <section className="space-y-2 border-t pt-4">
          <h3 className="text-sm font-semibold">{t("qa.savedList")}</h3>
          <p className="text-xs text-muted-foreground">{t("qa.savedHint")}</p>
          {saved.data?.map((entry) => (
            <div key={entry.id} className="flex items-center gap-2 rounded-md bg-muted/40 px-3 py-1">
              <button disabled={ask.isPending} className="min-w-0 flex-1 break-words text-left text-sm hover:underline"
                onClick={() => { setFilter(""); setEventSearch(""); update({ ...entry.request, semantic: canGenerate && entry.request.semantic }); }}>
                {entry.request.question}
              </button>
              {entry.newCount > 0 && <Badge>{t("qa.new", { n: entry.newCount })}</Badge>}
              <Button size="sm" variant="ghost" onClick={() => {
                focusProblem(entry.request.question);
                navigate("/knowledge");
              }}>{t("units.methods")}</Button>
              <Button size="icon" variant="ghost" aria-label={t("qa.remove", { question: entry.request.question })}
                disabled={forget.isPending} onClick={() => forget.mutate(entry.id)}><X className="h-4 w-4" /></Button>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

function AnswerView({ result, refresh }: { result: Answer; refresh: () => void }) {
  const { t } = useLanguage();
  const exportMD = useMutation({ mutationFn: api.exportAnswer });
  const select = usePrismStore((s) => s.setSelectedItem);
  return (
    <section className="space-y-4" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{t(`qa.${result.status}`)}</h3>
        <Button variant="outline" size="sm" disabled={exportMD.isPending} onClick={() => exportMD.mutate(result)}>
          <FileDown className="h-4 w-4" />{t("qa.export")}
        </Button>
      </div>
      {exportMD.data && <p className="select-text break-all text-xs">{t("qa.exported", { path: exportMD.data.path })}</p>}
      {exportMD.isError && <p role="alert" className="text-destructive">{t("qa.exportError")}</p>}
      {result.reason && <p className="text-sm text-muted-foreground">{t(`qa.${result.reason}`)}</p>}
      {result.unitEvidence?.map((unit) => <UnitAnswer key={unit.id} unit={unit} refresh={refresh} />)}
      {(["disagreements", "claims"] as const).map((section) => result[section].length > 0 && (
        <Card key={section}>
          <CardContent className="space-y-3 p-4">
            <h4 className="text-xs font-medium text-muted-foreground">{t(`qa.${section}`)}</h4>
            {result[section].map((claim, i) => {
              const index = result.evidence.findIndex((v) => v.itemId === claim.itemId);
              const source = result.evidence[index];
              return (
                <div key={i} className="space-y-1 text-sm">
                  {claim.nature && <Badge variant="outline">{t(`qa.nature.${claim.nature}`)}</Badge>}
                  <p className="font-medium">{claim.text}</p>
                  <blockquote className="border-l-2 border-primary pl-3 text-muted-foreground">{claim.quote}</blockquote>
                  <button className="text-xs text-primary hover:underline" onClick={() => { usePrismStore.getState().focusProblem(result.request.question); select(source.itemId, source.origin === "content" ? claim.quote : undefined); }}>
                    [{index + 1}] {source.sourceName} · {source.day}
                  </button>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ))}
      {result.evidence.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold">{t("qa.sources", { n: result.evidence.length })}</h4>
          <Badge variant="outline">{t(result.semanticUsed ? "qa.hybrid" : "qa.keyword")}</Badge>
        </div>
      )}
      {result.evidence.map((entry, i) => <EvidenceCard key={entry.itemId} entry={entry} problem={result.request.question} number={i + 1} />)}
    </section>
  );
}

function EvidenceCard({ entry, number, problem }: { entry: Evidence; number?: number; problem: string }) {
  const { t } = useLanguage();
  const select = usePrismStore((s) => s.setSelectedItem);
  const url = parseHttpUrl(entry.url);
  return (
    <Card>
      <CardContent className="space-y-2 break-words p-4 text-sm">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {number && <span>[{number}]</span>}
          <time dateTime={entry.publishedAt}>{entry.day}</time>
          <span>{entry.sourceName}</span>
          <Badge variant="outline">{t(`qa.origin.${entry.origin}`)}</Badge>
          {entry.nature && <Badge variant="outline">{t(`qa.nature.${entry.nature}`)}</Badge>}
        </div>
        <button className="text-left font-medium hover:underline" onClick={() => { usePrismStore.getState().focusProblem(problem); select(entry.itemId, entry.origin === "content" ? entry.excerpt : undefined); }}>{entry.title}</button>
        <p className="whitespace-pre-wrap text-muted-foreground">{entry.excerpt}</p>
        {url && <a className="inline-flex items-center gap-1 text-xs text-primary hover:underline" href={url.href}
          target="_blank" rel="noopener noreferrer">{t("brief.original")}<ExternalLink className="h-3 w-3" /></a>}
      </CardContent>
    </Card>
  );
}
