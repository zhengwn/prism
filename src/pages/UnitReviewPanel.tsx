import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { api, PrismAPIError } from "@/lib/api";
import { usePrismStore } from "@/store";
import { relations, type KnowledgeUnit, type Relation, type UnitComparison, type UnitSnapshot } from "@/types";

export function UnitReviewPanel({ unit, onChanged }: { unit: KnowledgeUnit; onChanged?: () => void }) {
  const { t } = useLanguage();
  const qc = useQueryClient();
  const [history, setHistory] = useState(false);
  const [count, setCount] = useState(5);
  const review = useQuery({
    queryKey: ["units", "review", unit.id, unit.revision],
    queryFn: () => api.unitReview(unit),
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (action: () => Promise<unknown>) => { await action(); },
    onSuccess: () => onChanged?.(),
    onSettled: () => qc.invalidateQueries({ queryKey: ["units"] }),
  });
  const data = review.data;
  const busy = change.isPending || review.isFetching;
  const failure = change.error ?? review.error;
  return (
    <section className="space-y-3 rounded-md bg-muted/40 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant={history ? "ghost" : "outline"} aria-pressed={!history}
          onClick={() => setHistory(false)}>{t("review.compare")}</Button>
        <Button size="sm" variant={history ? "outline" : "ghost"} data-testid="unit-history" aria-pressed={history}
          onClick={() => setHistory(true)}>{t("review.history")} · {unit.historyCount ?? 0}</Button>
        <span className="ml-auto text-xs text-muted-foreground">{t("review.current", { n: unit.revision })}</span>
      </div>
      {failure && <p role="alert" className="text-xs text-destructive">
        {t(failure instanceof PrismAPIError && failure.status === 409 ? "review.conflictError" : "units.error")}
        <Button size="sm" variant="ghost" onClick={() => {
          change.reset();
          void qc.invalidateQueries({ queryKey: ["units"] });
        }}>{t("common.retry")}</Button>
      </p>}
      {review.isPending && <p role="status">{t("units.loading")}</p>}
      {data && (history ? <>
        <p className="text-xs text-muted-foreground">{t(data.history.length ? "review.restoreHint" : "review.noHistory")}</p>
        {data.history.map((old) => <Revision key={old.revision} old={old} unit={unit} busy={busy}
          restore={() => change.mutate(() => api.restoreUnit(unit, old.revision))} />)}
      </> : <>
        <p className="text-xs text-muted-foreground">
          {t("review.sources", { n: data.supportingSources })} · {t("review.rule")}
        </p>
        {!data.comparisons.length && <p>{t("review.empty")}</p>}
        {data.comparisons.slice(0, count).map((comparison) => (
          <Comparison key={comparison.unit.id + (comparison.link?.id ?? "")} comparison={comparison}
            unit={unit} busy={busy} run={(action) => change.mutate(action)} />
        ))}
        {count < data.comparisons.length && <Button variant="outline" size="sm"
          onClick={() => setCount(count + 5)}>{t("inbox.loadMore")}</Button>}
      </>)}
    </section>
  );
}

function Comparison({ unit, comparison, busy, run }: {
  unit: KnowledgeUnit; comparison: UnitComparison; busy: boolean; run: (action: () => Promise<unknown>) => void;
}) {
  const { t } = useLanguage();
  const select = usePrismStore((s) => s.setSelectedItem);
  const [relation, setRelation] = useState<Relation | "">("");
  const { unit: peer, link, stale, suggestion } = comparison;
  const reverse = link?.base !== unit.id;
  return (
    <div className="space-y-2 rounded-md border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className={stale || suggestion === "conflict" ? "border-l-2 border-warning pl-2 font-medium text-foreground" : ""}>
          {link ? t(`review.${reverse ? "reverse" : "relation"}.${link.relation}`) : t(`review.suggest.${suggestion}`)}
        </span>
        <span>{t(`units.${peer.state}`)}</span>
      </div>
      <h4 className="font-medium">{peer.title}</h4>
      <p className="whitespace-pre-wrap">{peer.claim}</p>
      {peer.conditions && <p>{t("units.conditions")} · {peer.conditions}</p>}
      {peer.limitations && <p>{t("units.limitations")} · {peer.limitations}</p>}
      <blockquote className="border-l-2 pl-2 text-xs text-muted-foreground">{peer.quote}</blockquote>
      <button className="text-left text-xs underline" onClick={() => select(peer.itemId, peer.quote)}>
        {t("units.locate")} · {peer.sourceName} · {peer.articleTitle}
      </button>
      {stale && <p className="text-xs font-medium">{t("review.staleHint")}</p>}
      <div className="flex flex-wrap gap-2">
        {link ? <Button size="sm" variant="outline" disabled={busy}
          onClick={() => run(() => api.unlinkUnit(unit, link))}>{t("review.unlink")}</Button> : <>
          <select className="min-w-0 max-w-full rounded-md border bg-background p-1 text-xs"
            aria-label={t("review.choose")} value={relation} onChange={(e) => setRelation(e.target.value as Relation | "")}>
            <option value="">{t("review.choose")}</option>
            {relations.map((r) => <option key={r} value={r}>{t(`review.relation.${r}`)}</option>)}
          </select>
          <Button size="sm" disabled={!relation || busy} onClick={() => {
            if (relation) run(() => api.linkUnits(unit, peer, relation));
          }}>{t("review.apply")}</Button>
        </>}
      </div>
      {!link && (relation === "duplicate" || relation === "replace") &&
        <p className="text-xs">{t(relation === "duplicate" ? "review.foldHint" : "review.replaceHint")}</p>}
    </div>
  );
}

function Revision({ old, unit, busy, restore }: {
  old: UnitSnapshot; unit: KnowledgeUnit; busy: boolean; restore: () => void;
}) {
  const { t } = useLanguage();
  const [confirm, setConfirm] = useState(false);
  const fields = ["title", "kind", "state", "problem", "claim", "principle", "practice", "conditions", "limitations", "quote"] as const;
  function value(item: UnitSnapshot, field: typeof fields[number]) {
    if (field === "state") return t(`units.${item.state}`);
    if (field === "kind") return t(`quality.${item.kind}`);
    return item[field] || "—";
  }
  return (
    <details className="space-y-3 rounded-md border bg-card p-3">
      <summary data-testid="unit-snapshot" className="cursor-pointer">{t("review.version", { n: old.revision })} · {new Date(old.updatedAt).toLocaleString()} · {old.title}</summary>
      {fields.map((key) => <div key={key} className="text-xs">
        <p className="mb-1 font-medium">{t(`units.${key}`)}</p>
        <p className="whitespace-pre-wrap">{value(old, key)}</p>
        {old[key] !== unit[key] && <p className="mt-1 whitespace-pre-wrap border-l-2 border-primary pl-2 text-muted-foreground">
          {t("review.now")} · {value(unit, key)}
        </p>}
      </div>)}
      <div className="flex gap-2">
        <Button variant="outline" size="sm" data-testid="unit-restore" disabled={busy} onClick={() => setConfirm(!confirm)}>
          {t(confirm ? "units.cancel" : "review.restore")}
        </Button>
        {confirm && <Button size="sm" data-testid="unit-restore-confirm" disabled={busy} onClick={() => { setConfirm(false); restore(); }}>
          {t("review.confirm")}
        </Button>}
      </div>
    </details>
  );
}
