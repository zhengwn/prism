import { QuickNote } from "@/components/layout/Notes";
import { useModelAccess } from "@/hooks/useModelAccess";
import { ModelNotice } from "@/components/layout/ModelNotice";
import { PageFilter } from "@/components/layout/PageFilter";
import { isPartial, useActivity } from "@/store/activity";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, useMutation, useInfiniteQuery } from "@tanstack/react-query";
import { api, PrismAPIError } from "@/lib/api";
import { usePrismStore } from "@/store";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { formatRelativeTime, cn } from "@/lib/utils";
import { Inbox as InboxIcon, Star, SlidersHorizontal, RefreshCw, AlertCircle, Check } from "lucide-react";
import type { KnowledgeItem, SyncResult } from "@/types";
import { useLanguage } from "@/hooks/useLanguage";


type SyncUiState = "idle" | "running" | "success" | "error";

/**
 * Items fetched per page. The backend caps a single request at 200
 * (FastAPI `le=200` on the `limit` query param); 50 keeps the first
 * paint snappy while still reaching the end of a typical archive in a
 * couple of clicks.
 */
const PAGE_SIZE = 50;

/**
 * Pick the display title for an item. Bilingual preference follows the
 * current UI language — Chinese UI gets `titleZh` when available,
 * otherwise `titleEn`. DetailPanel has its own explicit EN/中 toggle
 * for users who want to peek at the other language.
 */
function displayTitle(item: KnowledgeItem, preferEn: boolean): string {
  if (preferEn) return item.titleEn || item.title;
  return item.titleZh || item.titleEn || item.title;
}

function displaySummary(item: KnowledgeItem, preferEn: boolean): string | undefined {
  if (preferEn) return item.summaryEn || item.summary;
  return item.summaryZh || item.summaryEn || item.summary;
}

export function InboxPage() {
  // The search input is now backed by the sidecar's FTS5 index
  // (see python/prism_sidecar/fts5.py). We pass the query down to
  // the API rather than filtering client-side, so the inbox
  // stays responsive even when there are thousands of items.
  //
  // Debounce: the input still updates the Zustand store on every
  // keystroke (so the search box always reflects what the user
  // typed), but we only fire the network query once the user has
  // stopped typing for 200ms. Without this, fast typing creates
  // a queue of in-flight requests that all resolve out of order
  // and the list flickers. The 200ms is small enough to feel
  // instant but long enough to coalesce most typing bursts.
  const setSearchQuery = usePrismStore(s => s.setSearchQuery);
  const searchQuery = usePrismStore((s) => s.searchQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(() => searchQuery.trim());
  useEffect(() => {
    const handle = window.setTimeout(() => {
      setDebouncedQuery(searchQuery.trim());
    }, 200);
    return () => window.clearTimeout(handle);
  }, [searchQuery]);

  const qc = useQueryClient();
  const selectedSourceId = usePrismStore((s) => s.selectedSourceId);
  const setSelectedSource = usePrismStore((s) => s.setSelectedSource);
  const selectedItemId = usePrismStore((s) => s.selectedItemId);
  const setSelectedItem = usePrismStore((s) => s.setSelectedItem);
  const statusFilter = usePrismStore((s) => s.statusFilter);
  const setStatusFilter = usePrismStore((s) => s.setStatusFilter);
  const tagFilter = usePrismStore((s) => s.tagFilter);
  const setTagFilter = usePrismStore((s) => s.setTagFilter);
  const searchMode = usePrismStore((s) => s.searchMode);
  const setSearchMode = usePrismStore((s) => s.setSearchMode);
  const recordManualJob = usePrismStore((s) => s.recordManualJob);
  const { t, language } = useLanguage();
  const preferEn = language === "en";

  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersButton = useRef<HTMLButtonElement>(null);

  // Semantic search availability + index counts. Drives the mode toggle and
  // action for making older articles searchable by meaning.
  const access = useModelAccess();
  const { data: searchStatus, isError: searchFailed, isPending: checkingSearch } = useQuery({
    queryKey: ["search-status"],
    queryFn: () => api.searchStatus(),
  });

  // Semantic mode only actually engages when it's available AND the user
  // has typed a query (KNN needs a query vector). Otherwise we use the FTS
  // path, which also serves the default no-query list.
  const semanticAvailable = !access.vectors && !searchFailed && searchStatus?.available;
  const useSemantic = searchMode === "semantic" && !!semanticAvailable && debouncedQuery.trim().length > 0;
  useEffect(() => {
    if (searchMode === "semantic" && access.vectors !== "checking" && !checkingSearch && !semanticAvailable) {
      setSearchMode("keyword");
    }
  }, [access.vectors, checkingSearch, searchMode, semanticAvailable, setSearchMode]);

  // Source / status filters are applied server-side (see api.listItems) —
  // they used to be client-side-only, which silently broke once a source
  // had more than the default page size of items (the filter only ever
  // saw the first page). Keeping them in the query key means switching a
  // filter refetches the *filtered* set from the sidecar instead of
  // re-slicing whatever happened to already be in memory.
  //
  // Paginated via useInfiniteQuery. The list used to be a single
  // `limit=200` request, so an archive with more than 200 items was
  // silently truncated — the older items were unreachable from the UI
  // no matter what you filtered or searched for. The backend already
  // supported `offset`; nothing ever sent it.
  const {
    data: itemPages,
    error: itemsError,
    isLoading,
    isLoadingError,
    isFetchNextPageError,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: [
      "items",
      { q: debouncedQuery, sourceId: selectedSourceId, status: statusFilter, tag: tagFilter, semantic: useSemantic },
    ],
    queryFn: ({ pageParam }) =>
      useSemantic
        ? api.semanticSearch({
            q: debouncedQuery,
            limit: PAGE_SIZE,
            offset: pageParam,
            sourceId: selectedSourceId ?? undefined,
            status: statusFilter,
            // The tag filter must be sent on the semantic path too —
            // the backend applies it in both modes, and omitting it
            // silently widened the result set while the tag chip
            // still looked selected.
            tag: tagFilter ?? undefined,
          })
        : api.listItems({
            q: debouncedQuery || undefined,
            limit: PAGE_SIZE,
            offset: pageParam,
            sourceId: selectedSourceId ?? undefined,
            status: statusFilter,
            tag: tagFilter ?? undefined,
          }),
    retry: useSemantic ? false : undefined,
    initialPageParam: 0,
    // A short page means the backend ran out of rows — no next page.
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      lastPage.length === PAGE_SIZE ? lastPageParam + lastPage.length : undefined,
  });

  const { data: sources } = useQuery({
    queryKey: ["sources"],
    queryFn: () => api.listSources(),
  });

  // User tags in the filter panel. Kept fresh on the same cache key that
  // DetailPanel invalidates after add/remove, so the list + counts update
  // as soon as the user tags something.
  const { data: tags } = useQuery({
    queryKey: ["tags"],
    queryFn: () => api.listTags(),
  });

  // Build / refresh the semantic index for distilled items missing a vector.
  const reindexMut = useMutation({
    mutationFn: () => api.reindexSemantic(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["search-status"] });
      qc.invalidateQueries({ queryKey: ["items"] });
    },
  });

  // Sync button state. `idle` is the default. While a sync is running we
  // lock the button. After it finishes we briefly show "success" or
  // "error" so the user gets feedback, then fall back to idle after 2s.
  const [syncState, setSyncState] = useState<SyncUiState>("idle");
  const [collection, setCollection] = useState<SyncResult | null>(null);
  const setToast = useActivity((s) => s.notify);
  const publish = useActivity((s) => s.publish);
  const resetTimer = useRef<number | null>(null);
  // Unmount guard for the sync poll loop in handleSync — without it the
  // 250ms polling kept firing until the job ended, long after the page
  // was gone. The job itself keeps running server-side either way.
  const aliveRef = useRef(true);
  // The job_id of the in-flight sync, captured when the POST
  // /api/sync call returns. Needed by handleCancel to call
  // POST /api/sync/{jobId}/cancel. Null when no sync is running.
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const activeJobRef = useRef<string | null>(null);
  const [cancelPending, setCancelPending] = useState(false);

  // Processing progress is independent of the collection job.

  useEffect(() => {
    if (!collection?.itemsNew) return;
    void qc.invalidateQueries({ queryKey: ["items"] });
  }, [collection?.itemsNew, qc]);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (resetTimer.current !== null) {
        window.clearTimeout(resetTimer.current);
      }
    };
  }, []);

  const handleSync = async () => {
    if (syncState === "running") return;
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    setSyncState("running");
    setToast(null);
    setActiveJobId(null);
    setCancelPending(false);
    try {
      // v0.2b: /api/sync returns immediately with status=running
      // and the pipeline runs in the background. We poll
      // /api/sync/{jobId} until it finishes (every 250ms) so the
      // UI can flip to success/error/cancelled as soon as the
      // job settles. Polling — not a one-shot await — is the
      // right pattern here because the job can take anywhere
      // from 1s (no sources, no items) to 30s+ (slow fetcher,
      // many items, slow LLM).
      const initial = await api.syncAll();
      const jobId = initial.jobId;
      setCollection(initial);
      recordManualJob(jobId);
      if (!aliveRef.current) return;
      activeJobRef.current = jobId;
      setActiveJobId(jobId);

      const POLL_MS = 250;
      let final = initial;
      while ((final.status === "running" || final.status === "pending") && aliveRef.current) {
        await new Promise<void>((r) => window.setTimeout(r, POLL_MS));
        if (!aliveRef.current) return;
        final = await api.getSyncStatus(jobId);
        if (aliveRef.current) setCollection(final);
      }
      // Unmounted mid-poll: skip every state update below (they'd be
      // no-ops anyway) and don't schedule the reset timer.
      if (!aliveRef.current) return;

      publish(final);
      // Now flip the button state to match the final status.
      if (final.status === "cancelled") {
        setSyncState("idle");
        setToast({
          kind: "info",
          text: t("inbox.syncResultCancelled", {
            done: final.sourcesDone,
            total: final.sourcesTotal,
          }),
        });
      } else if (final.status === "error") {
        const partial = isPartial(final);
        setSyncState(partial ? "idle" : "error");
        setToast({ kind: partial ? "warning" : "error",
          text: t(partial ? "inbox.syncPartial" : "inbox.syncError") });
      } else {
        setSyncState("success");
        setToast({
          kind: "success",
          text: t("inbox.syncResult", {
            new: final.itemsNew,
            distilled: final.itemsDistilled,
          }),
        });
      }
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["item"] });
      qc.invalidateQueries({ queryKey: ["sources"] });
      qc.invalidateQueries({ queryKey: ["sync-history"] });
      qc.invalidateQueries({ queryKey: ["processing"] });
      qc.invalidateQueries({ queryKey: ["distillPending"] });
      qc.invalidateQueries({ queryKey: ["search-status"] });
    } catch (e) {
      if (!aliveRef.current) return;
      console.error("[prism] sync failed:", e);
      setSyncState("error");
      setToast({ kind: "error", text: t("inbox.syncError") });
    } finally {
      setCollection(null);
      activeJobRef.current = null;
      // After a brief feedback window, drop back to idle. This lets the
      // success/error state be visible without persisting forever.
      // Skipped when unmounted — nothing left to reset, and the timer
      // would leak past the component's lifetime.
      if (aliveRef.current) {
        if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
        resetTimer.current = window.setTimeout(() => {
          setSyncState("idle");
          setActiveJobId(null);
        }, 2_500);
      }
    }
  };

  // The job poll observes cancellation after the current source stops.
  const handleCancel = async () => {
    if (!activeJobId || cancelPending) return;
    setCancelPending(true);
    try {
      await api.cancelSync(activeJobId);
    } catch (e) {
      console.error("[prism] cancel failed:", e);
      if (activeJobRef.current !== activeJobId || !aliveRef.current) return;
      setCancelPending(false);
      setToast({ kind: "error", text: t("inbox.syncCancelError") });
    }
  };

  // Source / status / text search are all applied server-side now (see
  // the useInfiniteQuery above) — `items` already reflects the current
  // filters. Every fetched page is concatenated into one flat list.
  const filteredItems: KnowledgeItem[] = itemPages?.pages.flat() ?? [];

  const lastSync = Math.max(0, ...(sources ?? [])
    .filter((source) => !selectedSourceId || source.id === selectedSourceId)
    .map((source) => Date.parse(source.lastSyncedAt ?? "") || 0));
  const showFilters = Boolean(semanticAvailable || tagFilter || tags?.length);
  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="inbox">
      <div className="shrink-0 border-b bg-background px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-lg font-semibold tracking-tight">{t("inbox.title")}</h2>
            <span className="text-xs text-muted-foreground">
              {t(hasNextPage ? "inbox.count_more" : "inbox.count", { count: filteredItems.length })}
            </span>
            {lastSync > 0 && (
              <time className="text-xs text-muted-foreground" dateTime={new Date(lastSync).toISOString()}>
                {t("inbox.lastSync", { time: formatRelativeTime(new Date(lastSync), t) })}
              </time>
            )}
          </div>
          <PageFilter value={searchQuery} onChange={setSearchQuery} label={t("search.inbox")} />
          <SyncButton
            state={syncState}
            onClick={syncState === "running" ? handleCancel : handleSync}
            disabled={syncState === "running" ? activeJobId === null || cancelPending : access.disconnected}
          />
        </div>
        {access.distillation && access.distillation !== "checking" && (
          <div className="mt-2"><ModelNotice reason={access.distillation} /></div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5" role="group" aria-label={t("inbox.status")}>
            {(["all", "unread", "starred", "archived"] as const).map((status) => (
              <Button key={status} size="sm" variant={statusFilter === status ? "secondary" : "ghost"}
                className="h-8 px-2" aria-pressed={statusFilter === status} onClick={() => setStatusFilter(status)}>
                {t(`statusFilter.${status}`)}
              </Button>
            ))}
          </div>
          <select className="ml-auto h-8 min-w-24 max-w-[12rem] flex-[1_1_6rem] truncate rounded-md border border-input bg-background px-2 text-xs"
            aria-label={t("inbox.sources")} value={selectedSourceId ?? ""}
            onChange={(event) => setSelectedSource(event.target.value || null)}>
            <option value="">{t("inbox.allSources")}</option>
            {sources?.map((source) => (
              <option key={source.id} value={source.id}>{source.name} · {source.itemCount}</option>
            ))}
          </select>
          {showFilters && <Button ref={filtersButton} size="sm" className="h-8 max-w-full px-2"
            aria-expanded={filtersOpen} aria-controls="inbox-filters" data-testid="toggle-filters"
            variant={filtersOpen || tagFilter || (searchMode === "semantic" && semanticAvailable) ? "secondary" : "outline"}
            onClick={() => setFiltersOpen(!filtersOpen)}>
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="max-w-28 truncate">{tagFilter ? `#${tagFilter}` : t("inbox.filter")}</span>
            {searchMode === "semantic" && semanticAvailable && <span>{t("inbox.searchMode_semantic")}</span>}
          </Button>}
        </div>
        {showFilters && filtersOpen && (
          <div id="inbox-filters" className="mt-2 max-h-40 space-y-2 overflow-y-auto rounded-lg bg-muted/50 p-2"
            onKeyDown={(e) => {
              if (e.key === "Escape") { setFiltersOpen(false); filtersButton.current?.focus(); }
            }}>
            {semanticAvailable && searchStatus && (
              <div className="flex flex-wrap items-center gap-1" data-testid="search-mode-toggle" role="group" aria-label={t("inbox.searchMode")}>
                {(["keyword", "semantic"] as const).map((mode) => (
                  <Button key={mode} size="sm" className="h-7" aria-pressed={searchMode === mode}
                    variant={searchMode === mode ? "default" : "ghost"}
                    onClick={() => setSearchMode(mode)} data-testid={`search-mode-${mode}`} data-active={searchMode === mode}>
                    {t(`inbox.searchMode_${mode}`)}
                  </Button>
                ))}
                {searchStatus.pending > 0 && <Button size="sm" variant="link" className="h-7"
                  onClick={() => reindexMut.mutate()} disabled={reindexMut.isPending} data-testid="reindex-semantic">
                  {reindexMut.isPending ? t("inbox.reindexing") : t("inbox.reindexPending", { n: searchStatus.pending })}
                </Button>}
                {reindexMut.isError && <span role="alert" className="text-xs text-destructive">{t("processing.error")}</span>}
              </div>
            )}
            {(tagFilter || !!tags?.length) && (
              <div className="flex flex-wrap gap-1" role="group" aria-label={t("inbox.tags")}>
                {tagFilter && <Button size="sm" variant="ghost" onClick={() => setTagFilter(null)}
                  data-testid="clear-tag-filter">{t("inbox.clearTagFilter")}</Button>}
                {tags?.map(({ tag, count }) => (
                  <Button key={tag} size="sm" className="h-7 max-w-full" aria-pressed={tagFilter === tag}
                    variant={tagFilter === tag ? "default" : "outline"} data-testid={`tag-filter-${tag}`}
                    onClick={() => setTagFilter(tagFilter === tag ? null : tag)}>
                    <span className="truncate">#{tag}</span><span className="opacity-75">{count}</span>
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        ) : isLoadingError ? (
          <div className="space-y-2 p-4" role="alert">
            <p className="text-sm text-destructive">{t(itemsError instanceof PrismAPIError && itemsError.status === 429
              ? "processing.searchLimit" : useSemantic ? "processing.noVectors" : "inbox.loadError")}</p>
            {useSemantic
              ? <Button variant="secondary" size="sm" onClick={() => setSearchMode("keyword")}>{t("access.useKeywords")}</Button>
              : <Button variant="secondary" size="sm" onClick={() => void refetch()}>{t("common.retry")}</Button>}
          </div>
        ) : filteredItems.length === 0 ? (
          <EmptyState filtered={Boolean(debouncedQuery || selectedSourceId || tagFilter || statusFilter !== "all")} />
        ) : (
          <div className="divide-y">
            {filteredItems.map((item) => (
              <ItemRow
                key={item.id}
                item={item}
                selected={item.id === selectedItemId}
                onClick={() => setSelectedItem(item.id)}
                summaryLabel={access.summaryLabel(item.sourceId, item.review?.skipped)}
                preferEn={preferEn}
              />
            ))}
            {/* "Load more" — the list used to stop at a hard 200-item
                ceiling with no way to reach anything older. */}
            {hasNextPage && (
              <div className="flex flex-col items-center gap-2 pt-2">
                {isFetchNextPageError && (
                  <p role="alert" className="text-sm text-destructive">{t("inbox.loadMoreError")}</p>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void fetchNextPage()}
                  disabled={isFetching}
                  data-testid="load-more"
                >
                  {isFetchingNextPage ? t("inbox.loadingMore") : t("inbox.loadMore")}
                </Button>
              </div>
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

function SyncButton({ state, onClick, disabled }: { state: SyncUiState; onClick: () => void; disabled: boolean }) {
  const { t } = useLanguage();
  // v0.2b: when the sync is running, this same button acts as
  // "Cancel" instead of being disabled. The parent wires the
  // click to handleCancel in that case, so the user can stop
  // a long-running sync without waiting for it to finish.
  const isCancel = state === "running";
  const label = isCancel
    ? t("inbox.syncCancel")
    : state === "success"
      ? t("inbox.syncSuccess")
      : state === "error"
        ? t("inbox.syncError")
        : t("inbox.syncNow");
  const Icon = isCancel
    ? AlertCircle
    : state === "success"
      ? Check
      : state === "error"
        ? AlertCircle
        : RefreshCw;
  return (
    <Button
      size="sm"
      variant={
        isCancel
          ? "outline"
          : state === "error"
            ? "destructive"
            : state === "success"
              ? "secondary"
              : "default"
      }
      onClick={onClick}
      disabled={disabled}
      className="gap-1.5"
      data-testid="sync-now-button"
      data-sync-state={state}
    >
      <Icon className={cn("h-3.5 w-3.5", state === "running" && "animate-spin")} />
      {label}
    </Button>
  );
}

function ItemRow({
  item,
  selected,
  onClick,
  preferEn,
  summaryLabel,
}: {
  item: KnowledgeItem;
  selected: boolean;
  onClick: () => void;
  preferEn: boolean;
  summaryLabel: string;
}) {
  const { t } = useLanguage();
  const summary = displaySummary(item, preferEn);
  const title = displayTitle(item, preferEn);
  return (
    <button
      type="button"
      className={cn(
        "block w-full border-l-[3px] border-l-transparent px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "border-l-primary bg-accent hover:bg-accent",
      )}
      onClick={onClick}
      aria-pressed={selected}
      data-testid="inbox-item"
    >
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        {item.status === "unread" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-info" role="img" aria-label={t("statusFilter.unread")} />}
        <span className="min-w-0 truncate font-medium">{item.sourceName}</span>
        {item.status === "starred" && <Star className="h-3.5 w-3.5 shrink-0 fill-warning text-warning" aria-label={t("statusFilter.starred")} />}
        {!item.distilledAt && <Badge variant="outline" className="shrink-0 text-[10px]">{t(summaryLabel)}</Badge>}
        <time className="ml-auto shrink-0 tabular-nums" dateTime={item.publishedAt}>{formatRelativeTime(item.publishedAt, t)}</time>
      </span>
      <span className={cn("mt-1 block break-words text-[15px] leading-snug", item.status === "unread" || selected ? "font-semibold" : "font-medium")}>
        {title}
      </span>
      {summary && summary.trim() !== title.trim() && (
        <span className="mt-1 line-clamp-2 break-words text-pretty text-[13px] leading-5 text-muted-foreground">{summary}</span>
      )}
    </button>
  );
}

function EmptyState({ filtered }: { filtered: boolean }) {
  const reset = usePrismStore(s => s.resetInboxFilters);
  const { t } = useLanguage();
  return (
    <div className="flex h-full items-center justify-center p-12">
      <div className="max-w-sm text-center space-y-3">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl prism-gradient">
          <InboxIcon className="h-6 w-6 text-foreground" />
        </div>
        <h3 className="text-sm font-semibold">{t(filtered ? "inbox.noMatches" : "inbox.emptyTitle")}</h3>
        {filtered && <Button size="sm" variant="outline" onClick={() => reset()}>{t("search.reset")}</Button>}
        {!filtered && <>
          <p className="text-xs text-muted-foreground">{t("inbox.emptyDescription")}</p>
          <div className="flex justify-center"><QuickNote inline /></div>
        </>}
      </div>
    </div>
  );
}
