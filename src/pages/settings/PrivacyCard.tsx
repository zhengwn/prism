import { ShieldCheck } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLanguage } from "@/hooks/useLanguage";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";

export function PrivacyCard() {
  const { t } = useLanguage();
  const qc = useQueryClient();
  const { data, isError, refetch } = useQuery({ queryKey: ["privacy"], queryFn: api.privacy });
  const change = useMutation({
    mutationFn: api.setPrivacy,
    onSuccess: (next) => {
      qc.setQueryData(["privacy"], next);
      for (const key of ["search-status", "processing"]) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  return (
    <Card id="privacy">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4" />{t("privacy.title")}
        </CardTitle>
        <CardDescription>{t("privacy.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {data && (["distillation", "vectors", "answers", "webhooks"] as const).map((key) => (
          <label key={key} className="flex items-start gap-3">
            <input type="checkbox" role="switch" aria-label={t(`privacy.${key}`)} className="mt-1"
              disabled={change.isPending} checked={data[key]}
              onChange={(e) => change.mutate({ ...data, [key]: e.target.checked })} />
            <span>{t(`privacy.${key}`)}
              <span className="mt-1 block text-xs text-muted-foreground">{t(`privacy.${key}Hint`)}</span>
            </span>
          </label>
        ))}
        {(isError || change.isError) && <p role="alert" className="text-destructive">
          {t("privacy.error")}
          <Button size="sm" variant="ghost" onClick={() => { change.reset(); void refetch(); }}>{t("common.retry")}</Button>
        </p>}
        {change.isSuccess && <p role="status" className="text-xs text-success">{t("privacy.saved")}</p>}
        <p className="text-xs leading-relaxed text-muted-foreground">{t("privacy.note")}</p>
      </CardContent>
    </Card>
  );
}
