import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePrismStore } from "@/store";
import { BookPlus } from "lucide-react";
import { api, PrismAPIError } from "@/lib/api";
import { useLanguage } from "@/hooks/useLanguage";
import { Button } from "@/components/ui/button";
import { unitKinds, type KnowledgeItem, type KnowledgeUnit, type UnitDraft, type UnitKind } from "@/types";

export function CreateUnit({ item }: { item: KnowledgeItem }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button data-testid="unit-create" size="sm" variant="outline" onClick={() => { setSaved(false); setOpen(true); }}>
        <BookPlus className="h-4 w-4" />{t("units.create")}
      </Button>
      {saved && <span role="status" className="text-xs text-muted-foreground">{t("units.saved")}</span>}
      {open && <UnitEditor article={item} close={(ok) => { setOpen(false); setSaved(ok); }} />}
    </div>
  );
}

const optional = ["principle", "practice", "conditions", "limitations"] as const;
type Props = ({ article: KnowledgeItem; unit?: never } | { unit: KnowledgeUnit; article?: never }) &
  { close: (saved: boolean) => void };

export function UnitEditor({ unit, article, close }: Props) {
  const { t } = useLanguage();
  const client = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const original = useRef<HTMLTextAreaElement>(null);
  const activeProblem = usePrismStore((s) => s.activeProblem);
  const itemId = unit?.itemId ?? article!.id;
  const detail = useQuery({
    queryKey: ["item", itemId], queryFn: () => api.getItem(itemId), enabled: !!unit,
  });
  const body = (article ?? detail.data)?.content ?? "";
  const [draft, setDraft] = useState<UnitDraft>(() => {
    const excerpt = article?.review?.excerpt;
    return {
      itemId, kind: unit?.kind ?? unitKinds.find((k) => article?.review?.labels.includes(k)) ?? "method",
      title: unit?.title ?? "", claim: unit?.claim ?? "", problem: unit?.problem ?? activeProblem,
      practice: unit?.practice ?? "", principle: unit?.principle ?? "",
      conditions: unit?.conditions ?? "", limitations: unit?.limitations ?? "",
      quote: unit?.quote ?? (excerpt && body.includes(excerpt) ? excerpt : ""),
      state: unit?.state ?? "candidate",
    };
  });
  useEffect(() => { dialog.current?.showModal(); }, []);
  const save = useMutation({
    mutationFn: () => api.saveUnit(draft, unit),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["units"] });
      close(true);
    },
  });
  const valid = !!draft.quote.trim() && body.includes(draft.quote.trim());
  const inputClass = "mt-1 block w-full rounded-md border bg-background px-3 py-2 text-sm font-normal";
  function field(name: keyof Omit<UnitDraft, "state" | "kind" | "itemId">, max: number, required = false) {
    const props = {
      "data-testid": `unit-${name}`, className: inputClass, value: draft[name], required, maxLength: max,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setDraft({ ...draft, [name]: e.target.value }),
    };
    return <label key={name} className="block text-xs font-medium">
      {t(`units.${name}`)}{required && " *"}
      {name === "title" ? <input {...props} /> : <textarea {...props} rows={name === "quote" ? 3 : 2} />}
    </label>;
  }
  return (
    <dialog ref={dialog} aria-labelledby="unit-heading" onCancel={(e) => {
      e.preventDefault();
      if (!save.isPending) close(false);
    }} className="m-auto max-h-[90vh] w-[min(38rem,94vw)] overflow-auto rounded-xl border bg-card text-card-foreground shadow-xl backdrop:bg-foreground/30">
      <form onSubmit={(e) => { e.preventDefault(); if (valid && !save.isPending) save.mutate(); }}>
        <div className="space-y-4 p-5">
          <h2 className="font-semibold" id="unit-heading">{t(unit ? "units.edit" : "units.create")}</h2>
          <p className="text-sm text-muted-foreground">{unit?.articleTitle ?? article?.title}</p>
          <label className="block text-xs font-medium">{t("units.kind")}
            <select className={inputClass} value={draft.kind}
              onChange={(e) => setDraft({ ...draft, kind: e.target.value as UnitKind })}>
              {unitKinds.map((kind) => <option key={kind} value={kind}>{t(`quality.${kind}`)}</option>)}
            </select>
          </label>
          {field("problem", 1000)}
          {field("title", 200, true)}
          {field("claim", 2000, true)}
          <details open={!draft.quote && !unit} className="rounded-lg border p-3 text-xs">
            <summary className="cursor-pointer font-medium">{t("units.choose")}</summary>
            <textarea ref={original} aria-label={t("processing.original")} className={inputClass} rows={6} readOnly value={body} />
            <Button className="mt-2" type="button" size="sm" variant="secondary" onClick={() => {
              const el = original.current;
              if (!el) return;
              const selection = el.value.slice(el.selectionStart, el.selectionEnd).trim();
              if (selection) setDraft({ ...draft, quote: selection });
            }}>{t("units.use")}</Button>
          </details>
          {field("quote", 2000, true)}
          {detail.isError && !article && <p role="alert">{t("units.error")}</p>}
          {body && draft.quote && (!valid || draft.quote.length > 2000) &&
            <p role="alert" className="text-xs text-destructive">{t("units.mismatch")}</p>}
          <details className="space-y-3">
            <summary className="cursor-pointer text-sm font-medium">{t("units.context")}</summary>
            {optional.map((key) => field(key, 1000))}
          </details>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={draft.state === "confirmed"} onChange={(e) =>
              setDraft({ ...draft, state: e.target.checked ? "confirmed" : "candidate" })} />
            {t("units.checked")}
          </label>
          {save.isError && <p className="text-sm text-destructive" role="alert">
            {t(save.error instanceof PrismAPIError && save.error.status === 409 ? "units.conflict" : "units.error")}
          </p>}
        </div>
        <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-card p-3">
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => close(false)}>{t("units.cancel")}</Button>
          <Button data-testid="unit-save" type="submit" disabled={!valid || !draft.title.trim() || !draft.claim.trim() || draft.quote.length > 2000 || save.isPending}>
            {t(draft.state === "confirmed" ? "units.saveConfirmed" : "units.save")}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
