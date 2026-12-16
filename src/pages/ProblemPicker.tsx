import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";

export function ProblemPicker() {
  const { t, language } = useLanguage();
  const navigate = useNavigate();
  const client = useQueryClient();
  const active = usePrismStore((s) => s.activeProblem);
  const focus = usePrismStore((s) => s.focusProblem);
  const problems = useQuery({ queryKey: ["units", "problems", "counts"], queryFn: api.unitProblems });
  const saved = useQuery({ queryKey: ["saved-questions"], queryFn: api.savedQuestions });
  const questions = new Set([
    ...(problems.data ?? []).map((p) => p.problem),
    ...(saved.data ?? []).map((s) => s.request.question),
  ]);
  if (active) questions.add(active);
  const current = problems.data?.find((p) => p.problem === active);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const save = useMutation({
    mutationFn: async (question: string) => {
      if (!saved.data?.some((s) => s.request.question === question)) {
        await api.saveQuestion({
          question, language, semantic: false, generate: false, limit: 10,
          sourceId: null, fromDay: null, toDay: null, eventId: null, tag: null,
        });
      }
    },
    onSuccess: (_, question) => {
      void client.invalidateQueries({ queryKey: ["saved-questions"] });
      focus(question);
      setText("");
      setAdding(false);
    },
  });
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <h2 className="text-sm font-semibold">{t("units.focus")}</h2>
      {adding ? (
        <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() && !save.isPending) save.mutate(text.trim());
        }}>
          <Input autoFocus maxLength={500} value={text} aria-label={t("units.newProblem")}
            placeholder={t("units.example")} onChange={(e) => setText(e.target.value)} />
          <p className="text-xs text-muted-foreground">{t("units.local")}</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" type="button" size="sm" disabled={save.isPending}
              onClick={() => { setAdding(false); save.reset(); }}>{t("units.cancel")}</Button>
            <Button type="submit" size="sm" disabled={!text.trim() || save.isPending}>{t("units.track")}</Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <select value={active} aria-label={t("units.focus")} onChange={(e) => focus(e.target.value)}
            className="h-9 min-w-0 max-w-full flex-[1_1_14rem] truncate rounded-md border bg-background px-2 text-sm">
            <option value="">{t("units.allProblems")}</option>
            {[...questions].map((q) => <option key={q} value={q}>{q}</option>)}
          </select>
          <Button size="sm" variant={questions.size ? "outline" : "default"} onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" />{t("units.newProblem")}
          </Button>
        </div>
      )}
      {!adding && active && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t("units.totals", {
            confirmed: current?.confirmed ?? 0, candidates: current?.candidates ?? 0,
          })}</p>
          {active.length <= 500 && <Button size="sm" variant="secondary" onClick={() => navigate("/ask?library=1")}>
            <Search className="h-4 w-4" />{t("units.find")}
          </Button>}
        </div>
      )}
      {(save.isError || problems.isError || saved.isError) && <p role="alert" className="text-xs text-destructive">{t("units.error")}</p>}
    </section>
  );
}
