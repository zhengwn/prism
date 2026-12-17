import { lazy, Suspense, useState } from "react";
import { BookOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { UnitEditor } from "@/components/layout/UnitEditor";
import { useLanguage } from "@/hooks/useLanguage";
import { usePrismStore } from "@/store";
import type { UnitCitation } from "@/types";

const ReviewPanel = lazy(() => import("./UnitReviewPanel").then((m) => ({ default: m.UnitReviewPanel })));

export function UnitAnswer({ unit, refresh }: { unit: UnitCitation; refresh: () => void }) {
  const { t } = useLanguage();
  const [editing, setEditing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const select = usePrismStore((s) => s.setSelectedItem);
  const focus = usePrismStore((s) => s.focusProblem);
  return (
    <Card className="space-y-3 break-words p-4 text-sm" data-testid="unit-answer">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{t(`quality.${unit.kind}`)}</Badge>
        <Badge variant="outline">{t(`qa.nature.${unit.nature}`)}</Badge>
        <Badge variant="outline">{t(`units.${unit.state}`)}</Badge>
        {unit.disputed && <Badge variant="outline" className="border-warning">{t("review.disputed")}</Badge>}
        {unit.possibleConflict && <Badge variant="outline" className="border-warning">{t("review.suggest.conflict")}</Badge>}
        {unit.needsReview && <Badge variant="outline" className="border-warning">{t("review.stale")}</Badge>}
        {unit.outdated && <Badge variant="outline">{t("review.outdated")}</Badge>}
        {!unit.usable && <Badge variant="outline">{t("qa.referenceOnly")}</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">{t("review.version", { n: unit.revision })}</span>
      </div>
      <h4 className="font-semibold">{unit.title}</h4>
      {unit.problem && <p className="text-xs text-muted-foreground">{t(unit.exactProblem ? "qa.same" : "qa.related")} · {unit.problem}</p>}
      <p className="whitespace-pre-wrap">{unit.claim}</p>
      <dl className="space-y-1.5">
        {(["principle", "practice", "conditions", "limitations"] as const).map((key) =>
          unit[key] && <div key={key} className="flex flex-wrap gap-x-3">
            <dt className="text-muted-foreground">{t(`units.${key}`)}</dt>
            <dd className="whitespace-pre-wrap">{unit[key]}</dd>
          </div>)}
      </dl>
      <blockquote className="whitespace-pre-wrap border-l-2 pl-3 text-muted-foreground">{unit.quote}</blockquote>
      <button className="flex items-center gap-2 text-left text-xs hover:underline"
        onClick={() => { focus(unit.problem); select(unit.itemId, unit.quote); }}>
        <BookOpen className="h-4 w-4 shrink-0" />{t("units.locate")} · {unit.sourceName} · {unit.articleTitle} · {unit.day}
      </button>
      <div className="flex flex-wrap justify-end gap-2 border-t pt-2">
        <Button variant="ghost" size="sm" aria-expanded={reviewing} onClick={() => setReviewing(!reviewing)}>
          {t(reviewing ? "review.close" : "qa.revisions")}
        </Button>
        <Button variant="outline" size="sm" onClick={() => setEditing(true)}>{t("qa.correct")}</Button>
      </div>
      {reviewing && <Suspense fallback={<p role="status">{t("units.loading")}</p>}>
        <ReviewPanel unit={unit} onChanged={refresh} />
      </Suspense>}
      {editing && <UnitEditor unit={unit} close={(saved) => {
        setEditing(false);
        if (saved) refresh();
      }} />}
    </Card>
  );
}
