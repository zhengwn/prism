import { PageFilter } from "@/components/layout/PageFilter";
import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, ExternalLink, Newspaper, RefreshCw, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { localDay, parseHttpUrl } from "@/lib/utils";
import { usePrismStore } from "@/store";
import type { EventArticle, EventEdit, NewsEvent } from "@/types";

const PAGE_SIZE = 25;

export function BriefPage() {
  const { t, language } = useLanguage();
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [q, setQ] = useState(search);
  const [day, setDay] = useState(localDay);
  const [all, setAll] = useState(false);
  const [timeline, setTimeline] = useState<string>();
  const [includeMuted, setIncludeMuted] = useState(false);
  const [interest, setInterest] = useState(true);
  const [topic, setTopic] = useState("");
  const [page, setPage] = useState(0);
  const [merge, setMerge] = useState<{ id: string; title: string }>();
  const [confirm, setConfirm] = useState<EventEdit>();
  useEffect(() => {
    const timer = window.setTimeout(() => { setQ(search.trim().slice(0, 200)); setPage(0); }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const { data: archive } = useQuery({
    queryKey: ["brief-days"], queryFn: api.editions, staleTime: 0, refetchInterval: 30_000,
  });
  const options = {
    day: all || timeline ? undefined : day, eventId: timeline,
    includeMuted: includeMuted || !!timeline, q: timeline ? "" : q,
    interest, limit: PAGE_SIZE, offset: timeline ? 0 : page * PAGE_SIZE,
  };
  const feed = useQuery({
    queryKey: ["event-feed", options], queryFn: () => api.eventFeed(options),
    staleTime: 0, refetchInterval: 15_000,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["event-feed"] });
    void qc.invalidateQueries({ queryKey: ["brief-days"] });
  };
  const generate = useMutation({ mutationFn: api.generateBrief, onSuccess: refresh });
  const follow = useMutation({
    mutationFn: ({ value, on }: { value: string; on: boolean }) => api.followTopic(value, on),
    onSuccess: () => { setTopic(""); setPage(0); refresh(); },
  });
  const edit = useMutation({
    mutationFn: api.editEvent,
    onSuccess: () => {
      setConfirm(undefined);
      setMerge(undefined);
      setTimeline(undefined);
      setPage(0);
      refresh();
    },
    onError: () => { setConfirm(undefined); setMerge(undefined); refresh(); },
  });
  const selectDay = (value: string) => {
    if (!value) return;
    setDay(value);
    setPage(0);
    setAll(false);
    setTimeline(undefined);
    generate.reset();
  };
  const title = (a: EventArticle) => language === "zh" ? a.titleZh || a.title : a.title;
  const data = feed.data;
  const previous = archive?.find((entry) => entry.count && entry.day < day);
  const archived = archive?.some((entry) => entry.day === day);
  return (
    <div className="h-full overflow-y-auto" data-testid="briefs">
      <div className="mx-auto max-w-4xl space-y-4 p-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Newspaper className="h-5 w-5 text-primary" />{t("nav.briefs")}
          </h2>
          {!timeline && <PageFilter value={search} onChange={setSearch} maxLength={200} label={t("search.events")} />}
          {timeline ? (
            <Button size="sm" variant="outline" onClick={() => setTimeline(undefined)}>{t("brief.back")}</Button>
          ) : (
            <div className="flex rounded-md bg-muted p-1">
              {[false, true].map((value) => (
                <Button key={String(value)} size="sm" variant={all === value ? "secondary" : "ghost"}
                  aria-pressed={all === value} onClick={() => { setAll(value); setPage(0); setMerge(undefined); }}>
                  {t(value ? "brief.all" : "brief.daily")}
                </Button>
              ))}
            </div>
          )}
        </header>
        {!timeline && !all && (
          <div className="flex flex-wrap items-center gap-2">
            <CalendarDays className="h-4 w-4 text-muted-foreground" />
            <Input type="date" className="w-auto" value={day} aria-label={t("brief.date")}
              onChange={(e) => selectDay(e.target.value)} />
            <Button variant="outline" size="sm" onClick={() => selectDay(localDay())}>{t("brief.today")}</Button>
            <select className="h-9 rounded-md border border-input bg-background px-2 text-sm"
              aria-label={t("brief.archive")} value="" onChange={(e) => selectDay(e.target.value)}>
              <option value="">{t("brief.archive")}</option>
              {archive?.map((entry) => (
                <option key={entry.day} value={entry.day}>{entry.day} · {entry.count}</option>
              ))}
            </select>
            <Button size="sm" variant="outline" disabled={generate.isPending}
              onClick={() => generate.mutate(day)}>
              <RefreshCw className="h-3.5 w-3.5" />{t(archived ? "brief.refresh" : "brief.generate")}
            </Button>
            {generate.isSuccess && generate.variables === day && <span role="status" className="text-xs text-muted-foreground">{t("brief.ready")}</span>}
          </div>
        )}
        {!timeline && (
          <>
            <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
              e.preventDefault();
              if (topic.trim()) follow.mutate({ value: topic.trim(), on: true });
            }}>
              <Input aria-label={t("brief.topic")} placeholder={t("brief.topic")} maxLength={60}
                className="h-8 w-44" value={topic} onChange={(e) => setTopic(e.target.value)} />
              <Button type="submit" size="sm" disabled={!topic.trim() || follow.isPending}>{t("brief.follow")}</Button>
              {data?.topics.map((value) => (
                <Button key={value} size="sm" variant="secondary" disabled={follow.isPending}
                  aria-label={t("brief.unfollow", { value })} onClick={() => follow.mutate({ value, on: false })}>
                  {value}<X className="h-3 w-3" />
                </Button>
              ))}
            </form>
            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              <span>{t("brief.total", { n: data?.total ?? 0 })}</span>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={interest}
                onChange={(e) => { setInterest(e.target.checked); setPage(0); }} />{t("brief.interest")}</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={includeMuted}
                onChange={(e) => { setIncludeMuted(e.target.checked); setPage(0); }} />{t("brief.showMuted")}</label>
            </div>
          </>
        )}
        {merge && !confirm && (
          <div className="sticky top-0 z-10 flex items-center justify-between gap-2 rounded-md border bg-card p-3 text-sm shadow-sm">
            <span>{t("brief.mergeHint", { title: merge.title })}</span>
            <Button size="sm" variant="ghost" onClick={() => setMerge(undefined)}>{t("common.close")}</Button>
          </div>
        )}
        {confirm && (
          <div role="alert" className="sticky top-0 z-10 space-y-2 rounded-md border bg-card p-3 text-sm shadow-sm">
            <p>{t(confirm.action === "merge" ? "brief.confirmMerge" : "brief.confirmSplit")}</p>
            <div className="flex gap-2">
              <Button size="sm" disabled={edit.isPending} onClick={() => edit.mutate(confirm)}>{t("brief.confirm")}</Button>
              <Button size="sm" variant="ghost" disabled={edit.isPending} onClick={() => setConfirm(undefined)}>{t("common.close")}</Button>
            </div>
          </div>
        )}
        {(edit.isError || generate.isError || follow.isError || feed.isError) && (
          <div role="alert" className="text-sm text-destructive">
            {t("brief.error")}
            <Button size="sm" variant="ghost" onClick={() => { generate.reset(); edit.reset(); follow.reset(); refresh(); }}>{t("common.retry")}</Button>
          </div>
        )}
        {feed.isLoading && <Skeleton className="h-40 w-full" />}
        {data?.events.length === 0 && (
          <div className="space-y-3 rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
            <p>{t(q || all || timeline ? "brief.noMatches" : "brief.empty")}</p>
            {!q && !all && !timeline && previous && (
              <Button size="sm" variant="outline" onClick={() => selectDay(previous.day)}>
                {t("brief.previous")}
              </Button>
            )}
          </div>
        )}
        {data?.events.map((event) => (
          <EventCard key={event.eventId + event.kind + event.articles.map((a) => a.itemId).join(",")} event={event} title={title}
            onTimeline={() => setTimeline(event.eventId)}
            onMute={() => edit.mutate({ action: event.muted ? "unmute" : "mute", eventId: event.eventId })}
            onSplit={(itemIds) => setConfirm({ action: "split", eventId: event.eventId, itemIds })}
            mergeTarget={merge?.id} locked={!!confirm || edit.isPending}
            onMerge={() => merge
              ? setConfirm({ action: "merge", eventId: event.eventId, targetId: merge.id })
              : setMerge({ id: event.eventId, title: title(event.articles[0]) })} />
        ))}
        {!timeline && (page > 0 || (data && data.total > PAGE_SIZE)) && (
          <div className="flex justify-between">
            <Button variant="outline" size="sm" disabled={!page} onClick={() => setPage(page - 1)}>{t("brief.prev")}</Button>
            <Button variant="outline" size="sm" disabled={!data || (page + 1) * PAGE_SIZE >= data.total}
              onClick={() => setPage(page + 1)}>{t("brief.next")}</Button>
          </div>
        )}
      </div>
    </div>
  );
}

function EventCard({ event, title, onTimeline, onMute, onSplit, mergeTarget, locked, onMerge }: {
  event: NewsEvent;
  title: (article: EventArticle) => string;
  onTimeline: () => void;
  onMute: () => void;
  onSplit: (ids: string[]) => void;
  mergeTarget?: string;
  locked: boolean;
  onMerge: () => void;
}) {
  const { t, language } = useLanguage();
  const select = usePrismStore((s) => s.setSelectedItem);
  const [selected, setSelected] = useState<string[]>([]);
  const timeline = event.kind === "timeline";
  return (
    <Card data-testid="event-card">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant={event.kind === "new" ? "default" : "secondary"}>{t(`brief.${event.kind}`)}</Badge>
          <span>{t("brief.reports", { n: event.articles.length, first: event.firstDay })}</span>
          {event.topics.map((topic) => <Badge key={topic} variant="outline">{topic}</Badge>)}
          {event.muted && <Badge variant="outline">{t("brief.muted")}</Badge>}
        </div>
        {event.changes.length > 0 && (
          <div className="space-y-2 rounded-md bg-muted/50 p-3">
            <h3 className="text-xs font-medium text-muted-foreground">{t("brief.changes")}</h3>
            {event.changes.map((change) => (
              <div key={change.itemIds[0]} className="whitespace-pre-line break-words text-sm leading-relaxed">
                {change.text}{" "}
                {change.itemIds.map((id) => (
                  <button key={id} type="button" className="mr-1 text-xs font-medium text-primary hover:underline"
                    onClick={() => select(id)}>[{event.articles.findIndex((a) => a.itemId === id) + 1}]</button>
                ))}
              </div>
            ))}
          </div>
        )}
        <ol className="divide-y divide-border">
          {event.articles.map((a, index) => {
            const url = parseHttpUrl(a.url);
            return (
              <li key={a.itemId} className="space-y-1.5 py-2">
                <div className="flex items-start gap-2">
                  {timeline && event.articles.length > 1 && (
                    <input type="checkbox" className="mt-1" checked={selected.includes(a.itemId)}
                      aria-label={t("brief.select", { title: title(a) })}
                      onChange={(e) => setSelected(e.target.checked
                        ? [...selected, a.itemId] : selected.filter((id) => id !== a.itemId))} />
                  )}
                  {event.changes.length > 0 && <span className="mt-0.5 text-xs text-muted-foreground">[{index + 1}]</span>}
                  <button type="button" className={index ? "text-left text-sm font-medium hover:underline" : "text-left font-semibold hover:underline"}
                    onClick={() => select(a.itemId)}>{title(a)}</button>
                </div>
                {timeline && a.summaryZh && <p className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground">{a.summaryZh}</p>}
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>{a.sourceName}</span>
                  <time dateTime={a.publishedAt}>{new Date(a.publishedAt).toLocaleString(language)}</time>
                  {url && <a href={url.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                    {t("brief.original")}<ExternalLink className="h-3 w-3" />
                  </a>}
                </div>
              </li>
            );
          })}
        </ol>
        <div className="flex flex-wrap gap-1 border-t border-border pt-2">
          <Link className="inline-flex items-center px-2 text-xs font-medium text-primary hover:underline"
            to={`/ask?event=${encodeURIComponent(event.eventId)}`}>{t("qa.askEvent")}</Link>
          {!timeline && <Button size="sm" variant="outline" onClick={onTimeline}>{t("brief.timeline")}</Button>}
          {timeline && event.articles.length > 1 && (
            <Button size="sm" variant="outline" disabled={locked || !selected.length || selected.length === event.articles.length}
              onClick={() => onSplit(selected)}>{t("brief.split")}</Button>
          )}
          <Button size="sm" variant="ghost" disabled={locked || mergeTarget === event.eventId}
            onClick={onMerge}>{t(mergeTarget ? "brief.mergeInto" : "brief.merge")}</Button>
          <Button size="sm" variant="ghost" disabled={locked} onClick={onMute}>
            {t(event.muted ? "brief.unmute" : "brief.mute")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
