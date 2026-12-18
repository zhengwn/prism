import { useModelAccess } from "@/hooks/useModelAccess";
import { CreateUnit } from "./UnitEditor";
import { useEffect, useRef, useState } from "react";
import { X, ExternalLink, Hash, PlayCircle, Star, Archive } from "lucide-react";
import { usePrismStore } from "@/store";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, PrismAPIError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { formatRelativeTime, cn, parseHttpUrl } from "@/lib/utils";
import { useLanguage } from "@/hooks/useLanguage";
import { parseInline, splitParagraphs } from "@/lib/inline-markdown";
import type { ItemStatus, KnowledgeItem } from "@/types";

type Lang = "zh" | "en";

/**
 * Pick the title/summary to render for the current language preference.
 * The `force` argument lets the explicit EN/中 toggle in the header
 * override the UI language.
 */
function pickLocalized(
  item: KnowledgeItem,
  lang: Lang,
): { title: string; summary?: string; keyPoints: string[]; tags: string[] } {
  if (lang === "en") {
    return {
      title: item.titleEn || item.title,
      summary: item.summaryEn ?? item.summary,
      keyPoints: item.keyPoints ?? item.keyPointsZh ?? [],
      tags: item.tagsZh ?? item.tags ?? [],
    };
  }
  return {
    title: item.titleZh || item.titleEn || item.title,
    summary: item.summaryZh ?? item.summaryEn ?? item.summary,
    keyPoints: item.keyPointsZh ?? item.keyPoints ?? [],
    tags: item.tagsZh ?? item.tags ?? [],
  };
}

export function DetailPanel() {
  const selectedItemId = usePrismStore((s) => s.selectedItemId);
  const setSelectedItem = usePrismStore((s) => s.setSelectedItem);
  if (!selectedItemId) return null;
  return <SelectedItemPanel key={selectedItemId} itemId={selectedItemId} onClose={() => setSelectedItem(null)} />;
}

function SelectedItemPanel({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const { t, language } = useLanguage();

  /**
   * The active language for the item preview. Defaults to the UI
   * language but the user can flip it with the EN / 中 buttons to peek
   * at the other version.
   */
  const access = useModelAccess();
  const [overrideLang, setOverrideLang] = useState<Lang | null>(null);
  const activeLang: Lang = overrideLang ?? (language === "en" ? "en" : "zh");

  const qc = useQueryClient();
  const { data: item, isLoading, error, refetch } = useQuery({
    queryKey: ["item", itemId],
    queryFn: () => api.getItem(itemId),
  });

  const statusMut = useMutation({
    mutationFn: ({ id, status }: { id: string; status: ItemStatus }) =>
      api.updateItemStatus(id, status),
    onSuccess: async (_item, { id }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["item", id] }),
        qc.invalidateQueries({ queryKey: ["items"] }),
      ]);
    },
  });

  // v0.5: user-tag add/remove. Both invalidate the item (to refresh its
  // chips), the item list (a tag filter may now include/exclude it), and
  // the tag list (the inbox rail's counts).
  const [tagInput, setTagInput] = useState("");
  const invalidateTags = (id: string) => {
    qc.invalidateQueries({ queryKey: ["item", id] });
    qc.invalidateQueries({ queryKey: ["items"] });
    qc.invalidateQueries({ queryKey: ["tags"] });
  };
  const addTagMut = useMutation({
    mutationFn: ({ id, tag }: { id: string; tag: string }) => api.addItemTag(id, tag),
    onSuccess: (_item, { id }) => {
      invalidateTags(id);
      setTagInput("");
    },
  });
  const removeTagMut = useMutation({
    mutationFn: ({ id, tag }: { id: string; tag: string }) => api.removeItemTag(id, tag),
    onSuccess: (_item, { id }) => invalidateTags(id),
  });
  const submitTag = (id: string) => {
    const tag = tagInput.trim();
    if (!tag || addTagMut.isPending) return;
    addTagMut.mutate({ id, tag });
  };

  // Opening an unread item marks it read — this is what makes the
  // inbox's "unread" filter mean something. Starred/archived items
  // are left alone (those are explicit user choices).
  useEffect(() => {
    if (item && item.status === "unread") {
      statusMut.mutate({ id: item.id, status: "read" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.status]);

  const quote = usePrismStore((s) => s.selectedQuote);
  const marker = useRef<HTMLElement>(null);
  const position = quote ? item?.content?.indexOf(quote) ?? -1 : -1;
  useEffect(() => {
    if (position >= 0) marker.current?.scrollIntoView({ block: "center" });
  }, [position, quote]);
  const localized = item ? pickLocalized(item, activeLang) : null;
  const hasEn = item ? Boolean(item.titleEn) : false;
  const hasZh = item ? Boolean(item.titleZh) : false;
  const notFound = error instanceof PrismAPIError && error.status === 404;
  const originalUrl = item ? parseHttpUrl(item.url) : null;

  return (
    <aside className="fixed inset-y-0 right-0 z-30 flex h-full w-[clamp(22rem,36vw,32rem)] max-w-full shrink-0 flex-col border-l bg-card shadow-lg min-[940px]:static min-[940px]:z-auto min-[940px]:shadow-none">
      {/* Header */}
      <div className="flex flex-col-reverse gap-3 border-b px-5 py-4">
        <div className="min-w-0 space-y-1.5">
          {isLoading ? (
            <>
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </>
          ) : item && localized ? (
            <>
              <h2 className="line-clamp-3 break-words text-lg font-semibold leading-snug">
                {localized.title}
              </h2>
              <p className="text-xs text-muted-foreground">
                {item.sourceName} · {formatRelativeTime(item.publishedAt, t)}
              </p>
            </>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {/* Star / archive toggles — the write path behind the inbox
              status filters. Statuses are one-dimensional (unread /
              read / starred / archived), matching the sidecar model:
              toggling off returns the item to "read". */}
          {item && (
            <>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                disabled={statusMut.isPending}
                onClick={() =>
                  statusMut.mutate({
                    id: item.id,
                    status: item.status === "starred" ? "read" : "starred",
                  })
                }
                aria-label={item.status === "starred" ? t("detail.unstar") : t("detail.star")}
                title={item.status === "starred" ? t("detail.unstar") : t("detail.star")}
                data-testid="detail-star-toggle"
              >
                <Star
                  className={cn(
                    "h-4 w-4",
                    item.status === "starred" && "fill-warning text-warning",
                  )}
                />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                disabled={statusMut.isPending}
                onClick={() =>
                  statusMut.mutate({
                    id: item.id,
                    status: item.status === "archived" ? "read" : "archived",
                  })
                }
                aria-label={item.status === "archived" ? t("detail.unarchive") : t("detail.archive")}
                title={item.status === "archived" ? t("detail.unarchive") : t("detail.archive")}
                data-testid="detail-archive-toggle"
              >
                <Archive
                  className={cn("h-4 w-4", item.status === "archived" && "text-primary")}
                />
              </Button>
            </>
          )}
          {/* Bilingual toggle — only render when both languages exist. */}
          {(hasEn && hasZh) && (
            <div
              role="group"
              aria-label={t("language.cardTitle")}
              className="inline-flex rounded-md border border-input bg-background p-0.5"
              data-testid="lang-toggle"
            >
              <LangPill
                label={t("detail.showEn")}
                active={activeLang === "en"}
                onClick={() => setOverrideLang("en")}
              />
              <LangPill
                label={t("detail.showZh")}
                active={activeLang === "zh"}
                onClick={() => setOverrideLang("zh")}
              />
            </div>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto h-7 w-7 shrink-0"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <ScrollArea className="flex-1">
        <div className="space-y-5 p-5">
          {statusMut.isError && (
            <p role="alert" className="text-sm text-destructive">{t("detail.statusError")}</p>
          )}
          {isLoading ? (
            <>
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-24 w-full" />
            </>
          ) : item ? (
            <>
              {isBilibiliItem(item) && (
                <VideoPlayer key={item.id} platform="bilibili" id={itemBvid(item)} />
              )}
              {isYouTubeItem(item) && (
                <VideoPlayer key={item.id} platform="youtube" id={itemYouTubeId(item)} />
              )}

              {/* Summary — rendered as 1+ paragraphs (the LLM
                  sometimes breaks with blank lines) and with
                  **bold** markers promoted to <strong> via the
                  parseInline helper. */}
              {item.content && (
                <details key={quote ?? item.id} open={!item.distilledAt || !!quote} className="rounded-md border border-border p-3">
                  <summary className="cursor-pointer text-sm font-medium">{t("processing.original")}</summary>
                  <div className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed">
                    {quote && position >= 0 ? (
                      <>{item.content.slice(0, position)}<mark ref={marker} className="rounded bg-warning/25 text-foreground">{quote}</mark>{item.content.slice(position + quote.length)}</>
                    ) : item.content}
                  </div>
                </details>
              )}
              {item.content && !item.review?.skipped && <CreateUnit item={item} />}
              {item.review && (
                <section className="space-y-2 text-xs text-muted-foreground" aria-label={t("quality.title")}>
                  {item.review.labels.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {item.review.labels.map((label) => (
                        <span key={label} className="rounded bg-muted px-2 py-1">{t(`quality.${label}`)}</span>
                      ))}
                    </div>
                  )}
                  {item.review.skipped && item.review.reason ? (
                    <p>{t(`quality.skip.${item.review.reason}`)}</p>
                  ) : item.review.thin && <p>{t("quality.thin")}</p>}
                  {item.review.excerpt && item.content?.includes(item.review.excerpt) && (
                    <details className="rounded-md border p-3">
                      <summary className="cursor-pointer font-medium text-foreground">{t("quality.candidate")}</summary>
                      <blockquote className="my-2 border-l-2 pl-3 text-sm leading-relaxed text-foreground">
                        {item.review.excerpt}
                      </blockquote>
                      <p>{t("quality.check")}</p>
                    </details>
                  )}
                </section>
              )}
              {(item.distilledAt || !item.content) && localized?.summary && (
                <section>
                  <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {!item.distilledAt || (activeLang === "en" && item.summaryEn) ? t("quality.preview") : t("detail.summary")}
                  </h3>
                  <div className="space-y-2 text-sm leading-relaxed">
                    {splitParagraphs(localized.summary).map((para, i) => (
                      <p key={i}>
                        {parseInline(para).map((node, j) =>
                          node.kind === "strong" ? (
                            <strong key={j} className="font-semibold text-foreground">
                              {node.text}
                            </strong>
                          ) : (
                            <span key={j} className="whitespace-pre-wrap">
                              {node.text}
                            </span>
                          ),
                        )}
                      </p>
                    ))}
                  </div>
                </section>
              )}

              {/* Key points — numbered so the reader can
                  reference point #3 instead of "the thing about
                  the kernel patch". The numbered chip replaces
                  the small bullet we had pre-v0.2b; it's louder
                  but the list was already structured, so a
                  numbered chip doesn't compete for attention
                  with anything else on the page. */}
              {localized && localized.keyPoints.length > 0 && (
                <section>
                  <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("detail.keyPoints")}
                  </h3>
                  <ol className="space-y-2 text-sm">
                    {localized.keyPoints.map((p, i) => (
                      <li key={i} className="flex gap-2.5">
                        <span
                          aria-hidden
                          className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-semibold tabular-nums text-primary"
                        >
                          {i + 1}
                        </span>
                        <span className="leading-relaxed">
                          {parseInline(p).map((node, j) =>
                            node.kind === "strong" ? (
                              <strong key={j} className="font-semibold text-foreground">
                                {node.text}
                              </strong>
                            ) : (
                              <span key={j} className="whitespace-pre-wrap">
                                {node.text}
                              </span>
                            ),
                          )}
                        </span>
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              {/* Tags — hash-prefixed chips (the social-tag
                  convention). Replaces the plain secondary Badge
                  from v0.2a: the leading # makes them feel
                  clickable / categorisable even though we don't
                  yet have a tag-click → filter action. When we
                  add that, the affordance will already be in
                  place. */}
              {localized && localized.tags.length > 0 && (
                <section>
                  <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("detail.tags")}
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {localized.tags.map((tag) => (
                      <Badge
                        key={tag}
                        variant="secondary"
                        className="gap-0.5 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground"
                      >
                        <Hash className="h-2.5 w-2.5" />
                        {tag}
                      </Badge>
                    ))}
                  </div>
                </section>
              )}

              {/* User tags — editable, distinct from the auto tags above.
                  Always shown (even with zero tags) so the add affordance
                  is available. */}
              <section data-testid="user-tags">
                <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("detail.myTags")}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(item.userTags ?? []).map((tag) => (
                    <Badge
                      key={tag}
                      variant="outline"
                      className="gap-1 px-1.5 py-0.5 text-[10px] font-normal"
                      data-testid={`user-tag-${tag}`}
                    >
                      #{tag}
                      <button
                        type="button"
                        aria-label={t("detail.removeTag", { tag })}
                        title={t("detail.removeTag", { tag })}
                        disabled={removeTagMut.isPending}
                        onClick={() => removeTagMut.mutate({ id: item.id, tag })}
                        className="rounded-sm text-muted-foreground hover:text-destructive"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </Badge>
                  ))}
                  <input
                    value={tagInput}
                    onChange={(e) => {
                      setTagInput(e.target.value);
                      addTagMut.reset();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        submitTag(item.id);
                      }
                    }}
                    placeholder={t("detail.addTagPlaceholder")}
                    aria-label={t("detail.addTagPlaceholder")}
                    disabled={addTagMut.isPending}
                    maxLength={50}
                    data-testid="add-tag-input"
                    className="h-6 min-w-[6rem] flex-1 rounded border border-input bg-background px-1.5 text-[11px] placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                </div>
                {(addTagMut.isError || removeTagMut.isError) && (
                  <p role="alert" className="mt-2 text-xs text-destructive">{t("detail.tagError")}</p>
                )}
              </section>

              {/* Pending-distillation hint */}
              {!item.distilledAt && !item.review?.skipped && (
                <section className="rounded-md border border-dashed border-muted-foreground/30 bg-muted/40 p-3 text-xs text-muted-foreground">
                  {t(access.summaryLabel(item.sourceId))}
                </section>
              )}

              {/* Meta */}
              <section>
                <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("detail.metadata")}
                </h3>
                <dl className="space-y-1 text-xs">
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">{t("detail.type")}</dt>
                    <dd>{t(`detail.contentTypes.${item.contentType}`)}</dd>
                  </div>
                  {item.author && (
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">{t("detail.author")}</dt>
                      <dd className="truncate max-w-[200px]">{item.author}</dd>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">{t("detail.status")}</dt>
                    <dd>{t(`itemStatus.${item.status}`)}</dd>
                  </div>
                </dl>
              </section>
            </>
          ) : notFound ? (
            <p className="text-sm text-muted-foreground">{t("detail.notFound")}</p>
          ) : (
            <div className="space-y-2" role="alert">
              <p className="text-sm text-destructive">{t("detail.loadError")}</p>
              <Button variant="secondary" size="sm" onClick={() => void refetch()}>{t("common.retry")}</Button>
            </div>
          )}
        </div>
      </ScrollArea>

      {/* Footer */}
      {item && originalUrl && (
        <div className="space-y-2 border-t p-3">
          <a
            href={originalUrl.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-input bg-background px-3 text-xs font-medium hover:bg-accent hover:text-accent-foreground"
            data-testid="detail-open-original"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("detail.openOriginal")}
          </a>
          {isBilibiliItem(item) && (
            <a
              href={originalUrl.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-bilibili/40 bg-bilibili/10 px-3 text-xs font-medium text-bilibili hover:bg-bilibili/20"
              data-testid="detail-open-bilibili"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              {t("inbox.openOnBilibili")}
            </a>
          )}
          {isYouTubeItem(item) && (
            <a
              href={originalUrl.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-youtube/40 bg-youtube/10 px-3 text-xs font-medium text-youtube hover:bg-youtube/20"
              data-testid="detail-open-youtube"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              {t("inbox.openOnYoutube")}
            </a>
          )}
        </div>
      )}
    </aside>
  );
}

function LangPill({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors",
        active
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
      aria-pressed={active}
      data-active={active}
    >
      {label}
    </button>
  );
}

// Parse the hostname separately so text in an unrelated URL cannot opt into a player.
function isBilibiliItem(item: KnowledgeItem): boolean {
  const host = parseHttpUrl(item.url)?.hostname;
  return !!host && /(^|\.)bilibili\.com$/.test(host);
}

function itemBvid(item: KnowledgeItem): string | undefined {
  const bvid = item.metadataJson?.bvid;
  if (typeof bvid === "string" && /^BV[A-Za-z0-9]{10}$/.test(bvid)) return bvid;
  return parseHttpUrl(item.url)?.pathname.match(/\/video\/(BV[A-Za-z0-9]{10})(?:\/|$)/)?.[1];
}

function isYouTubeItem(item: KnowledgeItem): boolean {
  const url = parseHttpUrl(item.url);
  return !!url && (url.hostname === "youtu.be" || /(^|\.)youtube\.com$/.test(url.hostname));
}

function itemYouTubeId(item: KnowledgeItem): string | undefined {
  const url = parseHttpUrl(item.url);
  if (!url) return;
  const fromMeta = item.metadataJson?.video_id;
  const id = typeof fromMeta === "string" && fromMeta
    ? fromMeta
    : url.hostname === "youtu.be" ? url.pathname.split("/")[1] : url.searchParams.get("v");
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined;
}

function VideoPlayer({ platform, id }: { platform: "youtube" | "bilibili"; id?: string }) {
  const { t } = useLanguage();
  const [loaded, setLoaded] = useState<string>();
  const youtube = platform === "youtube";
  const title = t(youtube ? "inbox.youtubePlayer" : "inbox.bilibiliPlayer");
  if (!id) {
    return (
      <section className="rounded-md border border-dashed p-3 text-xs text-muted-foreground"
        data-testid={`detail-${platform}-missing`}>
        {t(youtube ? "inbox.youtubeSourceMissing" : "inbox.bilibiliSourceMissing")}
      </section>
    );
  }
  const src = youtube
    ? `https://www.youtube-nocookie.com/embed/${id}`
    : `https://player.bilibili.com/player.html?bvid=${id}&autoplay=0`;
  return (
    <section className="space-y-2 rounded-md border p-3" data-testid={`detail-${platform}-player`}>
      <h3 className="text-xs font-semibold text-muted-foreground">{title}</h3>
      {loaded === src ? <>
        <iframe
          src={src}
          title={title}
          allowFullScreen
          allow="encrypted-media; picture-in-picture"
          referrerPolicy="strict-origin"
          sandbox="allow-same-origin allow-scripts allow-presentation"
          className="aspect-video w-full rounded-md border"
        />
        <Button size="sm" variant="ghost" onClick={() => setLoaded(undefined)}>{t("inbox.unloadVideo")}</Button>
      </> : <>
        <p className="text-xs text-muted-foreground">{t("inbox.videoPrivacy", { host: new URL(src).hostname })}</p>
        <Button size="sm" variant="outline" onClick={() => setLoaded(src)}>
          <PlayCircle className="h-4 w-4" />{t("inbox.loadVideo")}
        </Button>
      </>}
    </section>
  );
}
