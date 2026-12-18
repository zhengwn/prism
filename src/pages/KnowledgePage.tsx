import { useModelAccess } from "@/hooks/useModelAccess";
import { useLocation } from "react-router-dom";
import { PageFilter } from "@/components/layout/PageFilter";
import { useInfiniteQuery } from "@tanstack/react-query";
import { NoteList } from "@/components/layout/Notes";
import { api } from "@/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Library, Search } from "lucide-react";
import { usePrismStore } from "@/store";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useLanguage } from "@/hooks/useLanguage";
import type { KnowledgeItem } from "@/types";

const AgentRecords = lazy(() => import("./AgentRecords").then(m => ({ default: m.AgentRecords })));
const UnitList = lazy(() => import("./UnitList").then(({ UnitList }) => ({ default: UnitList })));
const PAGE_SIZE = 50;

function pickTitle(item: KnowledgeItem, preferEn: boolean): string {
  if (preferEn) return item.titleEn || item.title;
  return item.titleZh || item.titleEn || item.title;
}

function pickSummary(item: KnowledgeItem, preferEn: boolean): string | undefined {
  if (preferEn) return item.summaryEn ?? item.summary;
  return item.summaryZh ?? item.summaryEn ?? item.summary;
}

function pickTags(item: KnowledgeItem): string[] {
  // Tags always surface in Chinese — the distiller is the source of truth
  // for tag translation.
  return item.tagsZh ?? item.tags ?? [];
}

export function KnowledgePage() {
  const { t } = useLanguage();
  const units = usePrismStore(s => s.knowledgeQuery);
  const setUnits = usePrismStore(s => s.setKnowledgeQuery);
  const [articles, setArticles] = useState("");
  const [agents, setAgents] = useState("");
  const filters = {
    units: { value: units, onChange: setUnits, label: t("search.units") },
    articles: { value: articles, onChange: setArticles, label: t("search.articles") },
    agents: { value: agents, onChange: setAgents, label: t("search.agents") },
  };
  const { hash } = useLocation();
  const [tab, setTab] = useState<"units" | "articles" | "agents">(hash === "#notes" ? "articles" : "units");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-5 py-3">
        {(["units", "articles", "agents"] as const).map(key => (
          <Button key={key} size="sm" variant={tab === key ? "secondary" : "ghost"} aria-pressed={tab === key}
            onClick={() => setTab(key)}>
            {key === "articles" ? <>{t("notes.tab")} · <span>{t("knowledge.title")}</span></>
              : t(key === "agents" ? "agents.title" : "units.tab")}
          </Button>
        ))}
        <PageFilter {...filters[tab]} />
      </div>
      {tab === "articles" ? <ArticleArchive searchQuery={articles} /> : (
        <Suspense fallback={<p className="p-5 text-sm" role="status">{t("units.loading")}</p>}>
          {tab === "agents" ? <AgentRecords search={agents} /> : <UnitList onBrowse={() => setTab("articles")} />}
        </Suspense>
      )}
    </div>
  );
}

function ArticleArchive({ searchQuery }: { searchQuery: string }) {
  const access = useModelAccess();
  const select = usePrismStore((s) => s.setSelectedItem);
  const [query, setQuery] = useState(() => searchQuery.trim());
  useEffect(() => {
    const timeout = window.setTimeout(() => setQuery(searchQuery.trim()), 200);
    return () => window.clearTimeout(timeout);
  }, [searchQuery]);

  const {
    data,
    isPending,
    isLoadingError,
    isFetchNextPageError,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: ["items", "knowledge", query],
    queryFn: ({ pageParam }) => api.listItems({ q: query || undefined, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _pages, lastOffset) =>
      lastPage.length === PAGE_SIZE ? lastOffset + lastPage.length : undefined,
  });

  const { t, language } = useLanguage();
  const preferEn = language === "en";

  const { grouped, count } = useMemo(() => {
    const items = data?.pages.flat() ?? [];
    const map = new Map<string, { name: string; items: KnowledgeItem[] }>();
    for (const item of items) {
      const group = map.get(item.sourceId);
      if (group) group.items.push(item);
      else map.set(item.sourceId, { name: item.sourceName, items: [item] });
    }
    return { grouped: Array.from(map.entries()), count: items.length };
  }, [data]);

  return (
    <div className="h-full overflow-y-auto p-6">
      <NoteList query={query} />
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t("knowledge.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("knowledge.description")}</p>
        </div>
        {data && (
          <Badge variant="secondary" className="gap-1">
            <Library className="h-3 w-3" />
            {t(hasNextPage ? "knowledge.entriesLoaded" : "knowledge.entries", { count })}
          </Badge>
        )}
      </div>

      {isPending ? (
        <div className="space-y-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : isLoadingError ? (
        <div className="flex h-64 flex-col items-center justify-center gap-3 rounded-lg border border-dashed">
          <p role="alert" className="text-sm text-destructive">{t("knowledge.loadError")}</p>
          <Button variant="secondary" size="sm" onClick={() => void refetch()}>
            {t("knowledge.retry")}
          </Button>
        </div>
      ) : grouped.length === 0 ? (
        <div className="flex h-64 items-center justify-center rounded-lg border border-dashed">
          <div className="text-center space-y-2">
            <Search className="mx-auto h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              {query ? t("knowledge.noMatches") : t("knowledge.noKnowledge")}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {grouped.map(([sourceId, group]) => (
            <section key={sourceId}>
              <h3 className="mb-2 text-sm font-semibold">{group.name}</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                {group.items.map((item) => {
                  const tags = pickTags(item);
                  const title = pickTitle(item, preferEn);
                  const summary = pickSummary(item, preferEn);
                  return (
                    <Card key={item.id} className="hover:bg-accent/30">
                      <CardHeader className="pb-2">
                        <CardTitle className="text-sm">
                          <button className="line-clamp-2 text-left hover:underline" onClick={() => select(item.id)}>{title}</button>
                        </CardTitle>
                        {item.review?.thin && item.distilledAt && (
                          <CardDescription className="text-xs">{t("quality.thin")}</CardDescription>
                        )}
                        {tags.length > 0 && (
                          <CardDescription className="text-xs">
                            {tags.slice(0, 3).join(" · ")}
                          </CardDescription>
                        )}
                      </CardHeader>
                      <CardContent className="pt-0">
                        {item.distilledAt && summary ? (
                          <p className="line-clamp-3 text-xs text-muted-foreground">{summary}</p>
                        ) : (
                          <p className="text-xs italic text-muted-foreground">
                            {t(access.summaryLabel(item.sourceId, item.review?.skipped))}
                          </p>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </section>
          ))}
          {hasNextPage && (
            <div className="flex flex-col items-center gap-2">
              {isFetchNextPageError && (
                <p role="alert" className="text-sm text-destructive">{t("knowledge.loadMoreError")}</p>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void fetchNextPage()}
                disabled={isFetching}
              >
                {t(isFetchingNextPage ? "inbox.loadingMore" : "inbox.loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
