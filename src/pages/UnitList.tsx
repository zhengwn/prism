import { useEffect, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Check, Library } from "lucide-react";
import { UnitReviewPanel } from "./UnitReviewPanel";
import { ProblemPicker } from "./ProblemPicker";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { UnitEditor } from "@/components/layout/UnitEditor";
import { unitKinds, type KnowledgeUnit } from "@/types";

export function UnitList({ onBrowse }: { onBrowse: () => void }) {
  const { t } = useLanguage();
  const focusProblem = usePrismStore(s => s.focusProblem);
  const problem = usePrismStore((s) => s.activeProblem);
  const search = usePrismStore((s) => s.knowledgeQuery);
  const [query, setQuery] = useState(search.trim());
  const [kind, setKind] = useState("");
  const [state, setState] = useState("");
  const [editing, setEditing] = useState<KnowledgeUnit | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const result = useInfiniteQuery({
    queryKey: ["units", query, kind, state, problem],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.listUnits(query, kind, state, pageParam, problem),
    getNextPageParam: (last, _, offset) => last.length === 40 ? offset + 40 : undefined,
  });
  const units = result.data?.pages.flat() ?? [];
  const selectClass = "rounded-md border bg-background px-2 py-1.5 text-xs";
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
      <ProblemPicker />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t("units.hint")}</p>
        <div className="flex gap-2">
          <select className={selectClass} aria-label={t("units.kind")} value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">{t("units.allKinds")}</option>
            {unitKinds.map((k) => <option key={k} value={k}>{t(`quality.${k}`)}</option>)}
          </select>
          <select className={selectClass} aria-label={t("units.state")} value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">{t("units.allStates")}</option>
            {["candidate", "confirmed"].map((s) => <option key={s} value={s}>{t(`units.${s}`)}</option>)}
          </select>
        </div>
      </div>
      {result.isPending && <p role="status">{t("units.loading")}</p>}
      {result.isError && <div role="alert">{t("units.error")}
        <Button variant="ghost" onClick={() => void result.refetch()}>{t("common.retry")}</Button>
      </div>}
      {result.isSuccess && !units.length && (
        <section className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-lg border border-dashed p-5 text-center">
          <Library className="h-7 w-7 text-muted-foreground" />
          {query || kind || state ? <>
            <p>{t("knowledge.noMatches")}</p>
            <Button size="sm" variant="outline" onClick={() => {
              setKind("");
              setState("");
              focusProblem("");
            }}>{t("search.reset")}</Button>
          </> : <>
            <h2 className="font-semibold">{t(problem ? "units.first" : "units.empty")}</h2>
            <p className="max-w-sm text-sm text-muted-foreground">{t(problem ? "units.collect" : "units.start")}</p>
            <Button size="sm" onClick={onBrowse}>{t("units.browse")}</Button>
          </>}
        </section>
      )}
      {units.map((unit) => <UnitCard key={unit.id} unit={unit} edit={() => setEditing(unit)} />)}
      {result.hasNextPage && <Button variant="outline" onClick={() => void result.fetchNextPage()}
        disabled={result.isFetching}>{t("inbox.loadMore")}</Button>}
      {editing && <UnitEditor unit={editing} close={() => setEditing(null)} />}
    </div>
  );
}

function UnitCard({ unit, edit }: { unit: KnowledgeUnit; edit: () => void }) {
  const { t } = useLanguage();
  const client = useQueryClient();
  const select = usePrismStore((s) => s.setSelectedItem);
  const [reviewing, setReviewing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.deleteUnit(unit),
    onSuccess: () => client.invalidateQueries({ queryKey: ["units"] }),
    onError: () => { void client.invalidateQueries({ queryKey: ["units"] }); },
  });
  return (
    <article className="space-y-3 break-words rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{t(`quality.${unit.kind}`)}</Badge>
        <Badge variant="outline">
          {unit.state === "confirmed" && <Check className="mr-1 h-3 w-3 text-success" />}
          {t(`units.${unit.state}`)}
        </Badge>
        {unit.possibleConflict && <button className="rounded-md border border-warning px-2 py-1 text-xs"
          onClick={() => setReviewing(true)}>{t("review.suggest.conflict")}</button>}
        {unit.disputed && <Badge variant="outline" className="border-warning">{t("review.disputed")}</Badge>}
        {unit.outdated && <Badge variant="outline">{t("review.outdated")}</Badge>}
        {unit.needsReview && <Badge variant="outline" className="border-warning">{t("review.stale")}</Badge>}
        <time className="ml-auto text-xs text-muted-foreground">{new Date(unit.updatedAt).toLocaleDateString()}</time>
      </div>
      <h3 className="font-semibold">{unit.title}</h3>
      <p className="whitespace-pre-wrap text-sm leading-relaxed">{unit.claim}</p>
      <dl className="space-y-2 text-sm">
        {(["problem", "principle", "practice", "conditions", "limitations"] as const).map((key) =>
          unit[key] && <div key={key} className="flex flex-wrap gap-x-3">
            <dt className="text-muted-foreground">{t(`units.${key}`)}</dt>
            <dd className="whitespace-pre-wrap">{unit[key]}</dd>
          </div>)}
      </dl>
      <blockquote className="whitespace-pre-wrap border-l-2 pl-3 text-sm text-muted-foreground">{unit.quote}</blockquote>
      <button data-testid="unit-locate" className="flex max-w-full items-center gap-2 text-left text-xs hover:underline"
        onClick={() => select(unit.itemId, unit.quote)}>
        <BookOpen className="h-4 w-4 shrink-0" />{t("units.locate")} · {unit.sourceName} · {unit.articleTitle}
      </button>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-2">
        {!deleting && <Button size="sm" variant="secondary" className="mr-auto" data-testid="unit-review" aria-expanded={reviewing}
          onClick={() => setReviewing(!reviewing)}>
          {t(reviewing ? "review.close" : "review.open")}
          {!!unit.links && <span> · {unit.links}</span>}
        </Button>}
        {deleting && <span className="mr-auto text-xs">{t("units.deleteHint")}</span>}
        <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => setDeleting(!deleting)}>
          {t(deleting ? "units.cancel" : "units.delete")}
        </Button>
        {deleting ? <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
          {t("units.deleteConfirm")}</Button> :
          <Button size="sm" variant="outline" data-testid="unit-edit" onClick={edit}>{t("units.edit")}</Button>}
      </div>
      {reviewing && !deleting && <UnitReviewPanel unit={unit} />}
      {remove.isError && <p role="alert" className="text-sm text-destructive">{t("units.error")}</p>}
    </article>
  );
}
